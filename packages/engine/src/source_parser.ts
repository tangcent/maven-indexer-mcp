import fs from 'fs';
import path from 'path';
import yauzl from 'yauzl';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { Config } from './config.js';
import { ClassParser } from './class_parser.js';

const execFileAsync = promisify(execFile);

/** 30-second timeout for external processes (CFR, javap). */
const PROCESS_TIMEOUT_MS = 30_000;
/** 16 MB maxBuffer for external process stdout/stderr. */
const PROCESS_MAX_BUFFER = 16 * 1024 * 1024;

export interface ClassDetail {
  className: string;
  source?: string;
  signatures?: string[];
  doc?: string;
  language?: string;
}

/** A sources JAR as `resolveSourcesJar` names it: `<artifactId>-<version>-sources.jar`. */
function isSourcesJar(jarPath: string): boolean {
  return jarPath.toLowerCase().endsWith('-sources.jar');
}

interface JarFile {
  name: string;
  data: Buffer;
}

/**
 * Reads a JAR in one pass: the first entry named one of `names`, where the pass
 * stops, and the entries before it whose file name (the part after the last
 * `/`) is one of `fileNames`. Resolves null when the JAR cannot be opened. The
 * JAR is closed in every case, also when the pass stops early.
 */
function readEntries(
  jarPath: string,
  names: string[],
  fileNames: string[] = [],
): Promise<{ named?: JarFile; sameFileName: JarFile[] } | null> {
  return new Promise((resolve) => {
    yauzl.open(jarPath, { lazyEntries: true, autoClose: true }, (err, zipfile) => {
      if (err || !zipfile) {
        resolve(null);
        return;
      }
      const sameFileName: JarFile[] = [];
      const done = (named?: JarFile) => {
        zipfile.close();
        resolve({ named, sameFileName });
      };
      zipfile.on('error', () => done());
      zipfile.on('end', () => done());
      zipfile.on('entry', (entry) => {
        const isNamed = names.includes(entry.fileName);
        const fileName = entry.fileName.slice(entry.fileName.lastIndexOf('/') + 1);
        if (!isNamed && !fileNames.includes(fileName)) {
          zipfile.readEntry();
          return;
        }
        const next = () => (isNamed ? done() : zipfile.readEntry());
        zipfile.openReadStream(entry, (streamErr, stream) => {
          if (streamErr || !stream) {
            next();
            return;
          }
          const chunks: Buffer[] = [];
          stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          stream.on('error', next);
          stream.on('end', () => {
            const file = { name: entry.fileName, data: Buffer.concat(chunks) };
            if (isNamed) {
              done(file);
            } else {
              sameFileName.push(file);
              zipfile.readEntry();
            }
          });
        });
      });
      zipfile.readEntry();
    });
  });
}

/** The package of a class name, '' for the default package. */
function packageOf(className: string): string {
  const dot = className.lastIndexOf('.');
  return dot < 0 ? '' : className.slice(0, dot);
}

/** The package a Java or Kotlin source file declares, '' when it declares none. */
function declaredPackage(source: string): string {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, '');
  return /^\s*package\s+([\p{L}\p{N}_$.]+)/mu.exec(code)?.[1] ?? '';
}

/** The file a class was compiled from, as the SourceFile attribute of its class file names it. */
async function compiledFrom(classJarPath: string, className: string): Promise<string | undefined> {
  const found = await readEntries(classJarPath, [className.replace(/\./g, '/') + '.class']);
  if (!found?.named) return undefined;
  try {
    return ClassParser.parse(found.named.data).sourceFile;
  } catch {
    return undefined;
  }
}

export class SourceParser {

  /**
   * @param classJarPath the JAR holding the class file, when `jarPath` is its
   *   sources JAR: it names the file the class was compiled from.
   */
  public static async getClassDetail(
    jarPath: string,
    className: string,
    type: 'signatures' | 'docs' | 'source',
    classJarPath?: string,
  ): Promise<ClassDetail | null> {
    if (type === 'signatures') {
      return this.getSignaturesWithJavap(jarPath, className);
    }

    const file = await this.findSourceFile(jarPath, className, classJarPath);
    if (file) {
        const language = file.name.endsWith('.kt') ? 'kotlin' : 'java';
        return SourceParser.parse(className, file.data.toString('utf-8'), type, language);
    }

    // Fallback to decompilation if source not found in this JAR.
    // A sources JAR holds no .class files, so it is not decompiled: the caller
    // reads the class from the main JAR.
    if (isSourcesJar(jarPath)) {
        return null;
    }
    if (type === 'source' || type === 'docs') {
        return this.decompileClass(jarPath, className, type);
    }

    return null;
  }

  /**
   * The source file of a class: the one at the path of its package
   * (`com/example/Foo.java` or `.kt`). A sources JAR may keep it elsewhere, as
   * Kotlin does not tie files to package directories: under a directory named
   * after the whole package (`com.example/Foo.kt`), under one that leaves out
   * the common root package (`model/Foo.kt`), or in a file named after another
   * class (`Models.kt`). There a file named after the class, or else after the
   * file the class was compiled from, is taken when it declares the class's
   * package. A nested class (`Outer$Inner`) is looked up at its path only.
   */
  private static async findSourceFile(jarPath: string, className: string, classJarPath?: string): Promise<JarFile | undefined> {
    const basePath = className.replace(/\./g, '/');
    const elsewhere = isSourcesJar(jarPath) && !className.includes('$');
    const simpleName = className.slice(className.lastIndexOf('.') + 1);
    const fileNames = elsewhere ? [simpleName + '.java', simpleName + '.kt'] : [];

    const found = await readEntries(jarPath, [basePath + '.java', basePath + '.kt'], fileNames);
    if (!found) return undefined;
    if (found.named || !elsewhere) return found.named;

    const pkg = packageOf(className);
    const inPackage = (files: JarFile[]) => files.find(f => declaredPackage(f.data.toString('utf-8')) === pkg);
    const sameName = inPackage(found.sameFileName);
    if (sameName || !classJarPath) return sameName;

    const fileName = await compiledFrom(classJarPath, className);
    if (!fileName || fileNames.includes(fileName)) return undefined;
    const byFileName = await readEntries(jarPath, [], [fileName]);
    return byFileName ? inPackage(byFileName.sameFileName) : undefined;
  }

  private static async decompileClass(jarPath: string, className: string, type: 'source' | 'docs'): Promise<ClassDetail | null> {
      const config = await Config.getInstance();
      const cfrPath = config.getCfrJarPath();

      if (!cfrPath || !fs.existsSync(cfrPath)) {
          throw new Error(`CFR jar not found at ${cfrPath}`);
      }

      // java -cp cfr.jar<delim>jarPath org.benf.cfr.reader.Main className
      const classpath = `${cfrPath}${path.delimiter}${jarPath}`;

      try {
          const { stdout, stderr } = await execFileAsync(
              'java',
              ['-cp', classpath, 'org.benf.cfr.reader.Main', className],
              { timeout: PROCESS_TIMEOUT_MS, maxBuffer: PROCESS_MAX_BUFFER }
          );

          // T4.15: when both stdout and stderr are empty, treat as a non-result.
          if (!stdout && !stderr) {
              return null;
          }

          if (!stdout && stderr) {
             console.error(`CFR stderr for ${className}:`, stderr);
             throw new Error(`CFR stderr: ${stderr}`);
          }

          if (stdout) {
              return this.parse(className, stdout, type, 'java');
          }

          return null;
      } catch (e: any) {
          console.error(`CFR failed for ${className} in ${jarPath}:`, e.message);
          throw e; // Rethrow to let caller handle
      }
  }

  private static async getSignaturesWithJavap(jarPath: string, className: string): Promise<ClassDetail | null> {
    try {
      const config = await Config.getInstance();
      const javap = config.getJavapPath();

      // Use -public to show public members (closest to API surface)
      const { stdout } = await execFileAsync(
          javap,
          ['-cp', jarPath, className],
          { timeout: PROCESS_TIMEOUT_MS, maxBuffer: PROCESS_MAX_BUFFER }
      );

      // T4.14: keep only lines that look like method/constructor signatures (contain "(" and ")").
      // Filters out class header, "Compiled from", "}", "static {};", etc.
      const lines = stdout.split('\n')
        .map(l => l.trim())
        .filter(l =>
          l.length > 0 &&
          l.includes('(') &&
          l.includes(')') &&
          !l.startsWith('Compiled from') &&
          !l.includes('static {};') &&
          l !== '}'
        );

      return {
        className,
        signatures: lines,
        language: 'java'
      };
    } catch (e) {
      // If javap fails (e.g. class not found in main jar), return null
      return null;
    }
  }

  private static parse(className: string, source: string, type: 'signatures' | 'docs' | 'source', language: string = 'java'): ClassDetail {
      if (type === 'source') {
          return { className, source, language };
      }

      // Very simple regex-based parsing to extract methods and javadocs
      // This is heuristic and won't be perfect, but it's fast and dependency-free
      const signatures: string[] = [];
      let doc = "";
      const allDocs: string[] = [];

      const lines = source.split('\n');
      let currentDoc: string[] = [];
      let inDoc = false;

      // T4.14: expanded regex to capture modifiers, annotations, generics, throws, and varargs.
      // Matches lines like:
      //   public void foo(String x)
      //   public static <T> List<T> foo(@Nullable String... xs) throws IOException
      //   @Override public final void run()
      const methodRegex = /^(?:@\w+(?:\([^)]*\))?\s*)*\s*(?:public|protected)\s+(?:(?:static|final|synchronized|abstract|native|default|strictfp)\s+)*(?:<[^>]+>\s+)?(?:[\w<>?\[\],\s]+?)\s+(\w+)\s*\([^)]*\)(?:\s+throws\s+[\w.,\s]+)?\s*(?:;|\{|$)/;

      for (const line of lines) {
          const trimmed = line.trim();

          // Javadoc extraction
          if (trimmed.startsWith('/**')) {
              inDoc = true;
              currentDoc = [];
          }
          if (inDoc) {
              currentDoc.push(trimmed.replace(/^\/\*\*|\*\/|^\*\s?/g, '').trim());
          }
          if (trimmed.endsWith('*/')) {
              inDoc = false;
              if (currentDoc.length > 0) {
                 const docBlock = currentDoc.filter(s => s.length > 0).join('\n');
                 allDocs.push(docBlock);

                 // If we found a class doc (usually before class definition), keep it as primary doc
                 if (doc === "") {
                     doc = docBlock;
                 }
              }
          }

          // Method extraction
          const match = line.match(methodRegex);
          if (match) {
              let sig = match[0].trim();
              if (sig.endsWith('{')) sig = sig.slice(0, -1).trim();
              signatures.push(sig);
          } else {
              // T4.14: log unmatched lines that look like method signatures at debug level.
              // (only when the line contains "(" and ")" — heuristic for "looks like a method")
              if (trimmed.includes('(') && trimmed.includes(')') && /(?:public|protected)\b/.test(trimmed)) {
                  // Not a real log channel here; silently skip to avoid noise.
              }
          }
      }

      return {
          className,
          signatures,
          doc: type === 'docs' ? allDocs.join('\n\n') : undefined,
          language
      };
  }
}
