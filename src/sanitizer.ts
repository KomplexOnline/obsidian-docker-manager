import * as crypto from "crypto";
import { stringifyYaml } from "obsidian";

const DEFAULT_SENSITIVE_KEY_PATTERNS = [
  /password/i,
  /secret/i,
  /token/i,
  /api[_-]?key/i,
  /private[_-]?key/i,
  /access[_-]?key/i,
  /auth/i,
  /credential/i,
  /pass(word|phrase)?$/i,
  /jwt/i,
  /cookie/i,
  /session/i,
  /dsn/i,
  /connection[_-]?string/i,
];

export interface SanitizedYamlResult {
  sanitizedYaml: string;
  yamlHash: string;
}

export class YamlSanitizer {
  private sensitivePatterns: RegExp[];

  constructor(customPatterns: string[] = []) {
    const compiledCustom = customPatterns
      .map((p) => {
        try {
          return new RegExp(p, "i");
        } catch {
          return null;
        }
      })
      .filter((r): r is RegExp => r !== null);

    this.sensitivePatterns = [
      ...DEFAULT_SENSITIVE_KEY_PATTERNS,
      ...compiledCustom,
    ];
  }

  /**
   * Sanitizes a raw YAML string or Compose object while preserving all `#` comments
   * in raw YAML strings, masking sensitive values as `***`, and computing a SHA-256 hash.
   */
  public sanitizeComposeYaml(
    input: string | Record<string, unknown>
  ): SanitizedYamlResult {
    let sanitizedYaml: string;

    if (typeof input === "string") {
      sanitizedYaml = this.redactRawYamlPreservingComments(input);
    } else {
      const redactedObj = this.redactObject(input);
      // eslint-disable-next-line @typescript-eslint/no-unsafe-call -- Obsidian stringifyYaml accepts any and returns string
      sanitizedYaml = String(stringifyYaml(redactedObj)).trim();
    }

    const yamlHash = this.computeSha256(sanitizedYaml);
    return { sanitizedYaml, yamlHash };
  }

  public computeSha256(content: string): string {
    return crypto.createHash("sha256").update(content, "utf8").digest("hex");
  }

  /**
   * Masks sensitive environment variables and key-value secrets line-by-line
   * without stripping `#` comments or altering author formatting.
   */
  private redactRawYamlPreservingComments(rawYaml: string): string {
    const lines = rawYaml.replace(/\r\n/g, "\n").split("\n");

    const redactedLines = lines.map((line) => {
      const trimmed = line.trim();

      // Leave blank lines and full-line comments completely untouched
      if (!trimmed || trimmed.startsWith("#")) {
        return line;
      }

      // Separate trailing inline comment (e.g., `KEY: val # comment`) safely
      const { codePart, commentPart } = this.splitInlineComment(line);

      // Pattern 1: List item env var (`- SECRET_KEY=myvalue` or `- "SECRET_KEY=myvalue"`)
      const listEnvMatch = codePart.match(
        /^(\s*-\s*)(["']?)([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.+?)\2(\s*)$/
      );
      if (listEnvMatch) {
        const [, prefix, quote, envKey, envVal, suffix] = listEnvMatch;
        if (this.isSensitiveKey(envKey) && !this.isSafeVariableRef(envVal)) {
          return `${prefix}${quote}${envKey}=***${quote}${suffix}${commentPart}`;
        }
        return line;
      }

      // Pattern 2: YAML mapping (`SECRET_KEY: myvalue` or `password: "myvalue"`)
      const mapMatch = codePart.match(
        /^(\s*)(["']?)([A-Za-z_][A-Za-z0-9_.-]*)\2(\s*:\s*)(.+?)(\s*)$/
      );
      if (mapMatch) {
        const [, indent, quote, key, colon, val, suffix] = mapMatch;
        if (this.isSensitiveKey(key) && !this.isSafeVariableRef(val)) {
          return `${indent}${quote}${key}${quote}${colon}"***"${suffix}${commentPart}`;
        }
        return line;
      }

      return line;
    });

    return redactedLines.join("\n").trim();
  }

  /**
   * Splits a YAML line into its active content and any unquoted trailing `# comment`.
   */
  private splitInlineComment(line: string): {
    codePart: string;
    commentPart: string;
  } {
    let inSingle = false;
    let inDouble = false;

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
      } else if (ch === '"' && !inSingle && line[i - 1] !== "\\") {
        inDouble = !inDouble;
      } else if (
        ch === "#" &&
        !inSingle &&
        !inDouble &&
        (i === 0 || /\s/.test(line[i - 1]))
      ) {
        return {
          codePart: line.slice(0, i),
          commentPart: line.slice(i),
        };
      }
    }

    return { codePart: line, commentPart: "" };
  }

  private redactObject(node: unknown): unknown {
    if (Array.isArray(node)) {
      return node.map((item) => {
        if (typeof item === "string") {
          const eqIdx = item.indexOf("=");
          if (eqIdx > 0) {
            const key = item.slice(0, eqIdx).trim();
            const val = item.slice(eqIdx + 1);
            if (this.isSensitiveKey(key) && !this.isSafeVariableRef(val)) {
              return `${key}=***`;
            }
          }
        }
        return this.redactObject(item);
      });
    }

    if (node && typeof node === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (
          this.isSensitiveKey(k) &&
          (typeof v === "string" || typeof v === "number") &&
          !this.isSafeVariableRef(String(v))
        ) {
          out[k] = "***";
        } else {
          out[k] = this.redactObject(v);
        }
      }
      return out;
    }

    return node;
  }

  private isSensitiveKey(key: string): boolean {
    return this.sensitivePatterns.some((pattern) => pattern.test(key));
  }

  private isSafeVariableRef(val: string): boolean {
    const trimmed = val.replace(/^["']|["']$/g, "").trim();
    // Preserve ${VAR_NAME} placeholders and already-masked values
    return (
      trimmed === "***" ||
      trimmed === "" ||
      /^\$\{[A-Za-z0-9_.:-]+\}$/.test(trimmed)
    );
  }
}