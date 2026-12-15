import fsSync from 'node:fs';
import { DB } from '@maven-indexer/engine';
import { Indexer, Artifact } from '@maven-indexer/engine';
import { SourceParser } from '@maven-indexer/engine';
import { ArtifactResolver } from '@maven-indexer/engine';
import { resolveMainJar, resolveSourcesJar } from '@maven-indexer/engine';
import { GlobalOpts, resolveDbPath, assertIndexNotEmpty } from './shared.js';
import { print } from '@maven-indexer/engine';
import { resolve as smartResolve } from '@maven-indexer/engine';

const VALID_TYPES = ['signatures', 'docs', 'source'] as const;
type DetailType = typeof VALID_TYPES[number];

export async function run(
  className: string,
  opts: { type?: string; coordinate?: string } & GlobalOpts
): Promise<void> {
  // Validate type
  const type: DetailType = (opts.type as DetailType) ?? 'signatures';
  if (!VALID_TYPES.includes(type)) {
    process.stderr.write(`Invalid --type "${opts.type}". Must be one of: signatures, docs, source\n`);
    process.exit(1);
  }

  const db = DB.getInstance(resolveDbPath());
  assertIndexNotEmpty(db);

  const indexer = Indexer.getInstance();

  // If unqualified and no coordinate, try smart resolver
  let resolvedClassName = className;
  if (!className.includes('.') && !opts.coordinate) {
    const fqn = await smartResolve(className, process.cwd());
    if (fqn) {
      resolvedClassName = fqn;
    }
    // AC5/AC6: if fqn is null, fall through to index search with simple name;
    // resolveOne will return a descriptive message if not found
  }

  const resultText = await resolveOne(indexer, resolvedClassName, type, opts.coordinate);
  print('get-class', resultText, opts);
}

type LocatedResult = { artifact: Artifact; resolvedClassName: string } | { error: string };

async function locateArtifact(
  indexer: Indexer,
  clsName: string,
  coord?: string
): Promise<LocatedResult> {
  let resolvedClassName = clsName;

  if (coord) {
    const parts = coord.split(':');
    if (parts.length !== 3) {
      return { error: 'Invalid coordinate format. Expected groupId:artifactId:version' };
    }
    const artifact = indexer.getArtifactByCoordinate(parts[0], parts[1], parts[2]);
    if (!artifact) {
      return { error: `Artifact ${coord} not found in index.` };
    }
    return { artifact, resolvedClassName };
  }

  const exactMatch = indexer.findClass(clsName);

  if (!exactMatch) {
    // Try inner class resolution
    const innerClassMatch = indexer.findEnclosingClasses(clsName)[0];
    if (!innerClassMatch) {
      const matches = indexer.searchClass(clsName);
      if (matches.length > 0) {
        const suggestions = matches.map(m => `- ${m.className}`).join('\n');
        return { error: `Class '${clsName}' not found exactly. Did you mean:\n${suggestions}` };
      }
      return { error: `Class '${clsName}' not found in the index. Try 'search-classes' with a keyword if you are unsure of the full name.` };
    }
    resolvedClassName = innerClassMatch.resolvedName;

    const bestArt = await ArtifactResolver.resolveBestArtifact(innerClassMatch.artifacts);
    if (!bestArt) {
      return { error: `Class '${clsName}' found but no artifacts are associated with it.` };
    }
    return { artifact: bestArt, resolvedClassName };
  }

  const bestArtifact = await ArtifactResolver.resolveBestArtifact(exactMatch.artifacts);
  if (!bestArtifact) {
    return { error: `Class '${clsName}' found but no artifacts are associated with it (database inconsistency).` };
  }
  return { artifact: bestArtifact, resolvedClassName };
}

async function resolveOne(
  indexer: Indexer,
  clsName: string,
  type: DetailType,
  coord?: string
): Promise<string> {
  const located = await locateArtifact(indexer, clsName, coord);
  if ('error' in located) {
    return located.error;
  }

  let { artifact, resolvedClassName } = located;

  // The index can outlive the JAR it points at: clearing a Maven/Gradle cache
  // deletes files the index still references. Catch that here and re-index the
  // owning group so the class resolves against a JAR that actually exists,
  // instead of letting CFR fail later with a misleading "class not found".
  const initialMainJarPath = resolveMainJar(artifact);
  if (!fsSync.existsSync(initialMainJarPath)) {
    if (coord) {
      return `JAR not found on disk for ${artifact.groupId}:${artifact.artifactId}:${artifact.version} (${initialMainJarPath}). The index is stale — run 'maven-indexer-cli refresh-index'.`;
    }

    process.stderr.write(
      `Stale index: JAR missing on disk for ${artifact.groupId}:${artifact.artifactId}:${artifact.version} (${initialMainJarPath}). Re-indexing group '${artifact.groupId}'...\n`
    );
    const indexResult = await indexer.index({ groupIdPrefix: artifact.groupId, quickScan: true });
    if (indexResult.skipped) {
      return `JAR not found on disk for ${artifact.groupId}:${artifact.artifactId}:${artifact.version} (${initialMainJarPath}), and another maven-indexer process is currently indexing. Retry in a moment.`;
    }

    const retried = await locateArtifact(indexer, clsName, coord);
    if ('error' in retried) {
      return `JAR for ${artifact.groupId}:${artifact.artifactId}:${artifact.version} no longer exists on disk and could not be re-located after re-indexing:\n${retried.error}`;
    }

    const retriedMainJarPath = resolveMainJar(retried.artifact);
    if (!fsSync.existsSync(retriedMainJarPath)) {
      return `JAR not found on disk for ${retried.artifact.groupId}:${retried.artifact.artifactId}:${retried.artifact.version} (${retriedMainJarPath}). The index is stale — run 'maven-indexer-cli refresh-index'.`;
    }

    artifact = retried.artifact;
    resolvedClassName = retried.resolvedClassName;
  }

  let detail: Awaited<ReturnType<typeof SourceParser.getClassDetail>> = null;
  let usedDecompilation = false;
  let lastError = '';

  if (type === 'source' || type === 'docs') {
    if (artifact.hasSource) {
      const sourceJarPath = resolveSourcesJar(artifact);
      try {
        detail = await SourceParser.getClassDetail(sourceJarPath, resolvedClassName, type, resolveMainJar(artifact));
      } catch (e: any) {
        lastError = e.message;
      }
    }

    if (!detail) {
      const mainJarPath = resolveMainJar(artifact);
      try {
        detail = await SourceParser.getClassDetail(mainJarPath, resolvedClassName, type);
        if (detail && detail.source) {
          usedDecompilation = true;
        }
      } catch (e: any) {
        console.error(`Decompilation/MainJar access failed: ${e.message}`);
        lastError = e.message;
      }
    }
  } else {
    const mainJarPath = resolveMainJar(artifact);
    try {
      detail = await SourceParser.getClassDetail(mainJarPath, resolvedClassName, type);
    } catch (e: any) {
      lastError = e.message;
    }
  }

  try {
    const getResourcesFromArtifact = (name: string) =>
      indexer.getResourcesForClassInArtifact(name, artifact.id);

    let resources = getResourcesFromArtifact(clsName);
    if (resources.length === 0) {
      const parts = clsName.split('.');
      for (let i = parts.length - 1; i > 0; i--) {
        const candidate = parts.slice(0, i).join('.');
        const candidateResources = getResourcesFromArtifact(candidate);
        if (candidateResources.length > 0) {
          resources = candidateResources;
          break;
        }
      }
    }

    let crossArtifactResources: typeof resources = [];
    if (resources.length === 0) {
      crossArtifactResources = indexer.getResourcesForClass(clsName);
      if (crossArtifactResources.length === 0) {
        const parts = clsName.split('.');
        for (let i = parts.length - 1; i > 0; i--) {
          const candidate = parts.slice(0, i).join('.');
          const found = indexer.getResourcesForClass(candidate);
          if (found.length > 0) {
            crossArtifactResources = found;
            break;
          }
        }
      }
    }

    const allResources = resources.length > 0 ? resources : crossArtifactResources;
    const resourcesFromDifferentArtifact = resources.length === 0 && crossArtifactResources.length > 0;

    if (!detail && allResources.length === 0) {
      const debugInfo = `Artifact path: ${artifact.abspath}, hasSource: ${artifact.hasSource}`;
      const errorMsg = lastError ? `\nLast error: ${lastError}` : '';
      return `Class ${clsName} not found in artifact ${artifact.artifactId}. \nDebug info: ${debugInfo}${errorMsg}`;
    }

    let resultText = '';

    if (detail && !resourcesFromDifferentArtifact) {
      resultText += `### Class: ${detail.className}\n`;
      resultText += `Artifact: ${artifact.groupId}:${artifact.artifactId}:${artifact.version}\n\n`;

      if (usedDecompilation) {
        resultText += '*Source code decompiled from binary class file.*\n\n';
      }

      if (type === 'source') {
        const lang = detail.language || 'java';
        resultText += '```' + lang + '\n' + detail.source + '\n```';
      } else {
        if (detail.doc) {
          resultText += 'Documentation:\n' + detail.doc + '\n\n';
        }
        if (detail.signatures) {
          resultText += 'Methods:\n' + detail.signatures.join('\n') + '\n';
        }
      }
    } else if (!detail) {
      resultText += `### Class: ${clsName}\n`;
      resultText += `Artifact: ${artifact.groupId}:${artifact.artifactId}:${artifact.version}\n\n`;
    }

    if (allResources.length > 0) {
      resultText += '\n\n### Related Resources\n';
      for (const res of allResources) {
        const lang = res.type === 'proto' ? 'protobuf' : res.type;
        resultText += `\n**${res.path}** (${res.type})\n\`\`\`${lang}\n${res.content}\n\`\`\`\n`;
      }
    }

    return resultText;
  } catch (e: any) {
    return `Error reading source: ${e.message}`;
  }
}
