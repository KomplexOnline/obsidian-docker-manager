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

const SHA256_K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function sha256Hex(asciiInput: string): string {
  const bytes = new TextEncoder().encode(asciiInput);
  const bitLen = bytes.length * 8;
  const totalLen = (((bytes.length + 8) >> 6) + 1) * 64;
  const buffer = new Uint8Array(totalLen);
  buffer.set(bytes);
  buffer[bytes.length] = 0x80;

  const view = new DataView(buffer.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, "0"))
    .join("");
}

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

  public sanitizeComposeYaml(
    input: string | Record<string, unknown>
  ): SanitizedYamlResult {
    let sanitizedYaml: string;

    if (typeof input === "string") {
      sanitizedYaml = this.redactRawYamlPreservingComments(input);
    } else {
      const redactedObj = this.redactObject(input);
      sanitizedYaml = this.serializeYamlNode(redactedObj, 0).trim();
    }

    const yamlHash = this.computeSha256(sanitizedYaml);
    return { sanitizedYaml, yamlHash };
  }

  public computeSha256(content: string): string {
    return sha256Hex(content);
  }

  private serializeYamlNode(node: unknown, indentLevel: number): string {
    const indent = "  ".repeat(indentLevel);

    if (node === null || node === undefined) {
      return "null";
    }
    if (typeof node === "boolean" || typeof node === "number") {
      return String(node);
    }
    if (typeof node === "string") {
      return this.formatYamlScalar(node);
    }
    if (Array.isArray(node)) {
      if (node.length === 0) return "[]";
      return node
        .map((item) => {
          if (item !== null && typeof item === "object") {
            const nested = this.serializeYamlNode(item, indentLevel + 1);
            return `${indent}-\n${nested}`;
          }
          return `${indent}- ${this.serializeYamlNode(item, indentLevel + 1)}`;
        })
        .join("\n");
    }
    if (typeof node === "object") {
      const entries = Object.entries(node as Record<string, unknown>);
      if (entries.length === 0) return "{}";
      return entries
        .map(([key, val]) => {
          const safeKey = /^[A-Za-z0-9_.-]+$/.test(key)
            ? key
            : JSON.stringify(key);
          if (val !== null && typeof val === "object") {
            if (Array.isArray(val) && val.length === 0) {
              return `${indent}${safeKey}: []`;
            }
            if (!Array.isArray(val) && Object.keys(val).length === 0) {
              return `${indent}${safeKey}: {}`;
            }
            const nested = this.serializeYamlNode(val, indentLevel + 1);
            return `${indent}${safeKey}:\n${nested}`;
          }
          return `${indent}${safeKey}: ${this.serializeYamlNode(val, indentLevel + 1)}`;
        })
        .join("\n");
    }

    return JSON.stringify(String(node));
  }

  private formatYamlScalar(value: string): string {
    if (value === "") return '""';
    if (
      /[:#{}[\],&*!|>'"%@`?-]/.test(value) ||
      /^\s|\s$/.test(value) ||
      /^(true|false|null|yes|no|on|off)$/i.test(value) ||
      !Number.isNaN(Number(value))
    ) {
      return JSON.stringify(value);
    }
    return value;
  }

  private redactRawYamlPreservingComments(rawYaml: string): string {
    const lines = rawYaml.replace(/\r\n/g, "\n").split("\n");

    const redactedLines = lines.map((line) => {
      const trimmed = line.trim();

      if (!trimmed || trimmed.startsWith("#")) {
        return line;
      }

      const { codePart, commentPart } = this.splitInlineComment(line);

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
    return (
      trimmed === "***" ||
      trimmed === "" ||
      /^\$\{[A-Za-z0-9_.:-]+\}$/.test(trimmed)
    );
  }
}