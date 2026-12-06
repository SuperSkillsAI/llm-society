// Tolerant parsing of LLM replies that are supposed to be a single JSON
// object, but in practice arrive wrapped in prose, code fences, <think>
// blocks, with trailing commas / comments / single quotes, or truncated
// mid-object because max_tokens was hit.
//
// parseReply(text) -> plain object | null
// normalizeDecision(obj) -> object with a guaranteed-plain-text `reason`

function tryParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// A parsed object is worth preferring over any other merely-valid-JSON
// object (e.g. a stray `{x: 1}` sitting in prose) when it actually looks
// like a decision reply.
function looksLikeDecision(obj) {
  return isPlainObject(obj) && ("goal" in obj || "action" in obj || "reason" in obj);
}

// Strips <think>...</think> blocks (case-insensitive, may span lines). Also
// handles a lone closing tag with no opener at all (the opening tag itself
// got cut off by truncation, or was never there) by dropping everything up
// to and including it -- it's reasoning preamble, never part of the JSON.
// `unclosed` is true when an opening tag is left with no closing tag: the
// text after it is still searched, but the LAST decision wins there (see
// parseReply), because a draft decision inside the reasoning would otherwise
// beat the final answer that follows it.
function stripThink(text) {
  let out = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
  const unclosed = /<think>/i.test(out);
  if (!unclosed) {
    out = out.replace(/^[\s\S]*?<\/think>/i, "");
  }
  return { text: out, unclosed };
}

// Inner content of every ``` fenced block that holds a '{' (a fence around
// a shell snippet or an example must not hide the real JSON elsewhere).
function extractFencedBlocks(text) {
  const blocks = [];
  const re = /```(?:json|jsonc)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[1].includes("{")) blocks.push(m[1]);
  }
  return blocks;
}

// String/comment-aware scan starting at `startIdx` (which must point at a
// '{'). Returns { end, complete } where `end` is the index of the matching
// '}' (if complete) or the last index of the string (if not).
function scanObject(text, startIdx) {
  let depth = 0;
  let inStr = false;
  let strChar = null;
  let esc = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = startIdx; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      if (c === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (c === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === strChar) inStr = false;
      continue;
    }

    if (c === '"' || c === "'") {
      inStr = true;
      strChar = c;
      continue;
    }
    if (c === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (c === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (c === "{") {
      depth++;
      continue;
    }
    if (c === "}") {
      depth--;
      if (depth === 0) return { end: i, complete: true };
      continue;
    }
  }
  return { end: text.length - 1, complete: false };
}

// Removes // line comments and /* */ block comments that live outside strings.
function stripComments(s) {
  let out = "";
  let inStr = false;
  let strChar = null;
  let esc = false;

  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    const next = s[i + 1];

    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === strChar) inStr = false;
      continue;
    }

    if (c === '"' || c === "'") {
      inStr = true;
      strChar = c;
      out += c;
      continue;
    }
    if (c === "/" && next === "/") {
      while (i < s.length && s[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && next === "*") {
      i += 2;
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++;
      i++; // land on the closing '/'
      continue;
    }
    out += c;
  }
  return out;
}

// Removes a trailing comma that appears right before a closing `}` or `]`
// (across whitespace/newlines), string-aware.
function stripTrailingCommas(s) {
  let out = "";
  let inStr = false;
  let strChar = null;
  let esc = false;

  for (let i = 0; i < s.length; i++) {
    const c = s[i];

    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === strChar) inStr = false;
      continue;
    }

    if (c === '"' || c === "'") {
      inStr = true;
      strChar = c;
      out += c;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < s.length && /\s/.test(s[j])) j++;
      if (s[j] === "}" || s[j] === "]") {
        continue; // drop this comma
      }
    }
    out += c;
  }
  return out;
}

// Converts single-quoted keys/strings to double-quoted ones. Always uses a
// string-aware tokenizer so apostrophes inside legitimate double-quoted
// strings (e.g. "I don't") -- and escaped apostrophes inside single-quoted
// ones (e.g. 'I don\'t') -- are preserved exactly, never corrupted by a
// naive global quote-char replace.
function convertSingleQuotes(s) {
  let out = "";
  let i = 0;
  while (i < s.length) {
    const c = s[i];

    if (c === '"') {
      out += c;
      i++;
      while (i < s.length) {
        const ch = s[i];
        if (ch === "\\") {
          out += ch;
          i++;
          if (i < s.length) {
            out += s[i];
            i++;
          }
          continue;
        }
        out += ch;
        i++;
        if (ch === '"') break;
      }
      continue;
    }

    if (c === "'") {
      // Single-quoted string -> re-emit as a double-quoted string.
      out += '"';
      i++;
      while (i < s.length) {
        const ch = s[i];
        if (ch === "\\") {
          const nextCh = s[i + 1];
          if (nextCh === "'") {
            out += "'";
            i += 2;
            continue;
          }
          out += ch;
          i++;
          if (i < s.length) {
            out += s[i];
            i++;
          }
          continue;
        }
        if (ch === "'") {
          i++;
          break;
        }
        if (ch === '"') {
          out += '\\"';
          i++;
          continue;
        }
        out += ch;
        i++;
      }
      out += '"';
      continue;
    }

    out += c;
    i++;
  }
  return out;
}

// Inserts a comma between two adjacent values that aren't separated by one
// (a common LLM slip: forgetting the comma between two sibling properties
// or two sibling array elements, e.g. `"reason": "..."\n  "say": "..."`).
// String-aware; a no-op on already-valid JSON, since a value is never
// followed directly by another value's opening token without a comma in
// well-formed JSON.
function insertMissingCommas(s) {
  let out = "";
  let inStr = false;
  let strChar = null;
  let esc = false;
  // True right after a value has ended (closing quote, `}`, or `]`) and no
  // comma/colon/opening-bracket has been seen since.
  let pendingValueEnd = false;

  for (let i = 0; i < s.length; i++) {
    const c = s[i];

    if (inStr) {
      out += c;
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === strChar) {
        inStr = false;
        pendingValueEnd = true;
      }
      continue;
    }

    if (c === '"' || c === "'") {
      if (pendingValueEnd) out += ",";
      inStr = true;
      strChar = c;
      pendingValueEnd = false;
      out += c;
      continue;
    }
    if (c === "{" || c === "[") {
      if (pendingValueEnd) out += ",";
      pendingValueEnd = false;
      out += c;
      continue;
    }
    if (c === "}" || c === "]") {
      out += c;
      pendingValueEnd = true;
      continue;
    }
    if (c === "," || c === ":") {
      out += c;
      pendingValueEnd = false;
      continue;
    }
    if (/\s/.test(c)) {
      out += c;
      continue;
    }
    // Bare literals (numbers, true/false/null): pass through untouched.
    // Adjacency repair for those isn't needed by any case seen so far.
    out += c;
  }
  return out;
}

// A cut inside a string can land right after a backslash or inside a \uXXXX
// escape; closing the string there would leave an invalid escape, and the
// repair would then throw away the whole (often most valuable) reason.
// `esc` is the scanner's "previous char was an unconsumed backslash" state.
function trimDanglingEscape(str, esc) {
  if (esc) return str.slice(0, -1);
  const m = str.match(/(\\+)u[0-9a-fA-F]{0,3}$/);
  // An even run of backslashes is escaped backslashes, so the 'u' is plain text.
  if (m && m[1].length % 2 === 1) return str.slice(0, str.length - m[0].length + m[1].length - 1);
  return str;
}

// Attempts to repair JSON that was truncated mid-object (e.g. cut off by
// max_tokens). `body` must start with '{' or '['.
function repairTruncated(body) {
  if (body[0] !== "{" && body[0] !== "[") return null;

  const stack = [];
  let inStr = false;
  let strChar = null;
  let esc = false;
  let inLineComment = false;
  let inBlockComment = false;
  const cuts = [];

  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    const next = body[i + 1];

    if (inLineComment) {
      if (c === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (c === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === strChar) inStr = false;
      continue;
    }

    if (c === '"' || c === "'") {
      inStr = true;
      strChar = c;
      continue;
    }
    if (c === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (c === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (c === "{" || c === "[") {
      stack.push(c);
      continue;
    }
    if (c === "}" || c === "]") {
      stack.pop();
      continue;
    }
    if (c === ",") {
      cuts.push({ idx: i, stack: stack.slice() });
    }
  }

  const closersFor = (snap) => snap.map((open) => (open === "{" ? "}" : "]")).reverse().join("");
  const finalDepth = stack.length;

  // Attempt 1: the cut left a dangling top-level string/closers only. Safe
  // only at depth <= 1: a dangling top-level string (reason/say cut
  // mid-sentence) can be closed and kept, but a cut inside a nested
  // container (e.g. a buildActions entry) must NOT be "completed" this way
  // -- it would silently keep a corrupted partial value (a block name cut
  // to "oak", a coordinate missing its sibling fields).
  if (finalDepth <= 1) {
    let candidate = body;
    if (inStr) candidate = trimDanglingEscape(candidate, esc) + strChar;
    candidate += closersFor(stack);
    const parsed = tryParse(candidate);
    if (parsed !== null) return candidate;
  }

  // Attempt 2: drop the trailing incomplete element. Candidate cut points,
  // rightmost first (keeps the most real data); a candidate is accepted
  // only if the result parses.
  //  - end of text, when it ends right after a closed `}` / `]` (clean cut
  //    at an element boundary: every entry so far is complete);
  //  - a comma, cutting it and everything after it. Only commas directly
  //    inside an array or the top-level object qualify: a comma inside a
  //    nested object (one buildActions entry) would keep that entry as a
  //    partial value with missing sibling fields, so the whole entry has to
  //    go instead -- that is what the next comma out achieves.
  if (!inStr && !inLineComment && !inBlockComment && /[}\]]\s*$/.test(body)) {
    const candidate = body + closersFor(stack);
    if (tryParse(candidate) !== null) return candidate;
  }
  for (let k = cuts.length - 1; k >= 0; k--) {
    const { idx, stack: snap } = cuts[k];
    if (snap.length > 1 && snap[snap.length - 1] !== "[") continue;
    const candidate = body.slice(0, idx) + closersFor(snap);
    if (tryParse(candidate) !== null) return candidate;
  }

  return null;
}

// Attempts to extract and parse a balanced (or truncated) object starting
// at `startIdx` of `s`. Returns a non-empty plain object, or null.
function tryExtractObjectAt(s, startIdx) {
  const { end, complete } = scanObject(s, startIdx);
  const candidateText = complete ? s.slice(startIdx, end + 1) : s.slice(startIdx);

  let parsed = tryParse(candidateText);
  if (parsed === null) {
    const cleaned = insertMissingCommas(stripTrailingCommas(stripComments(candidateText)));
    parsed = tryParse(cleaned);
    if (parsed === null) {
      const requoted = convertSingleQuotes(cleaned);
      parsed = tryParse(requoted);
      if (parsed === null) {
        const repaired = repairTruncated(requoted);
        if (repaired !== null) parsed = tryParse(repaired);
      }
    }
  }

  if (parsed !== null && isPlainObject(parsed) && Object.keys(parsed).length > 0) {
    return parsed;
  }
  return null;
}

const MAX_DECODE_DEPTH = 5;

export function parseReply(text, depth = 0) {
  if (typeof text !== "string" || text.length === 0) return null;
  if (depth > MAX_DECODE_DEPTH) return null;

  // Fast path: the whole reply is already valid JSON on its own. Must
  // return a plain object -- the contract is object | null, so a reply
  // that is just a JSON number/boolean/array is not a usable decision on
  // its own. A reply that is itself a JSON-encoded STRING (double
  // encoding, e.g. JSON.stringify(JSON.stringify(decision))) is unwrapped
  // recursively, bounded by `depth`.
  const whole = tryParse(text);
  if (whole !== null) {
    if (isPlainObject(whole)) return whole;
    if (typeof whole === "string") return parseReply(whole, depth + 1);
    // number/boolean/array/null: fall through to the tolerant pass below,
    // which will look for an embedded object and otherwise yield null.
  }

  const { text: stripped, unclosed } = stripThink(text);

  // Fenced blocks are tried first, but only when a fence opens before the
  // first '{': a fence that appears AFTER a '{' is far more likely to be
  // literal text sitting inside a JSON string value (e.g. a double-encoded
  // `reason` that itself got wrapped in a code fence) than a real wrapper
  // around the whole reply. Using it there would throw away the real outer
  // object and parse only the inner one. The unfenced text is always the
  // last resort, so a fence around something that is not the answer (a shell
  // snippet, an example) never costs us a valid reply sitting beside it.
  const firstBrace = stripped.indexOf("{");
  const firstFence = stripped.indexOf("```");
  const sources = [];
  if (firstFence !== -1 && (firstBrace === -1 || firstFence < firstBrace)) {
    sources.push(...extractFencedBlocks(stripped));
  }
  sources.push(stripped);

  let weak = null;
  for (const src of sources) {
    const found = findDecision(src, unclosed);
    if (found === null) continue;
    if (found.whole) return found.obj;
    if (weak === null) weak = found.obj;
  }
  return weak;
}

// Tries every '{' in `s` as a possible start of the real object (prose
// before/after it, or an unrelated brace earlier in the text, must not make
// us miss the real one). Preference: an object with both goal/action AND
// reason (a whole decision, `whole: true`) > any decision-looking object
// (goal/action/reason) > the first non-empty object that merely parses.
// The first whole decision wins, except with `preferLast` (text after an
// unclosed <think>): there the last one wins, skipping past it so objects
// nested inside it are not mistaken for later decisions.
function findDecision(s, preferLast) {
  let last = null;
  let decisionLike = null;
  let fallback = null;
  let idx = s.indexOf("{");
  while (idx !== -1) {
    const parsed = tryExtractObjectAt(s, idx);
    if (parsed !== null) {
      if (looksLikeDecision(parsed)) {
        if (("goal" in parsed || "action" in parsed) && "reason" in parsed) {
          if (!preferLast) return { obj: parsed, whole: true };
          last = parsed;
          const { end } = scanObject(s, idx);
          idx = s.indexOf("{", end + 1);
          continue;
        }
        if (decisionLike === null) decisionLike = parsed;
      } else if (fallback === null) fallback = parsed;
    }
    idx = s.indexOf("{", idx + 1);
  }
  if (last !== null) return { obj: last, whole: true };
  const weak = decisionLike ?? fallback;
  return weak === null ? null : { obj: weak, whole: false };
}

function isUsableInner(obj) {
  return isPlainObject(obj) && (typeof obj.reason === "string" || "goal" in obj || "action" in obj);
}

// Parses a value that is supposed to be plain text, but may itself be a
// (possibly fenced, possibly double-encoded) JSON object. Returns the parsed
// object, or null if `text` isn't JSON-ish, or if it parses to something
// that doesn't look like a decision at all (guards against e.g. a stray
// `{...}` in ordinary prose being mistaken for nested JSON).
function tryParseNestedJson(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;

  const looksJsonish =
    trimmed.startsWith("{") || /```/.test(trimmed) || (trimmed.startsWith('"') && trimmed.includes("{"));
  if (!looksJsonish) return null;

  let inner = parseReply(trimmed);
  if (inner && isUsableInner(inner)) return inner;

  // Possibly a JSON-string-encoded string, e.g. "{\"goal\":...}"
  if (trimmed.startsWith('"')) {
    try {
      const unescaped = JSON.parse(trimmed);
      if (typeof unescaped === "string") {
        inner = parseReply(unescaped);
        if (inner && isUsableInner(inner)) return inner;
      }
    } catch {
      /* ignore */
    }
  }
  return null;
}

const PLACEHOLDER = /^(null|none)?$/i;

// An outer value that carries no information (missing, "", "null"/"none"
// strings, or itself leftover JSON) must not block the unwrapped inner one.
function isMissingOrPlaceholder(v) {
  if (v === undefined || v === null) return true;
  if (typeof v !== "string") return false;
  const t = v.trim();
  return PLACEHOLDER.test(t) || t.startsWith("{");
}

// Copies goal/say/buildActions from an unwrapped inner decision into
// `result` wherever the outer value is missing or a placeholder, and
// replaces `reason` with the inner plain-text one.
function mergeInner(result, inner) {
  for (const key of ["goal", "say", "buildActions"]) {
    if (isMissingOrPlaceholder(result[key]) && inner[key] !== undefined) result[key] = inner[key];
  }
  result.reason = typeof inner.reason === "string" ? inner.reason : "";
}

export function normalizeDecision(obj, depth = 0) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;

  const result = { ...obj };

  let candidateText = null;
  let fromThought = false;

  if (typeof result.reason === "string") {
    candidateText = result.reason;
  } else if (isPlainObject(result.reason) && depth < 3) {
    // `reason` is itself a nested decision object (not a JSON *string*,
    // just a real object) -- unwrap it the same way a parsed/double-
    // encoded string would be.
    mergeInner(result, normalizeDecision(result.reason, depth + 1));
  } else if (typeof result.thought === "string") {
    candidateText = result.thought;
    fromThought = true;
  }

  if (candidateText && depth < 3) {
    const inner = tryParseNestedJson(candidateText);
    if (inner) {
      const normalizedInner = normalizeDecision(inner, depth + 1);
      mergeInner(result, normalizedInner);
      if (fromThought) {
        // The contract says nested JSON in `reason` OR `thought` must be
        // unwrapped -- don't leave the raw JSON sitting in `thought` once
        // we've extracted a plain-text reason from it.
        if (typeof normalizedInner.reason === "string") {
          result.thought = normalizedInner.reason;
        } else {
          delete result.thought;
        }
      }
    }
  }

  // Guarantee reason is plain text, never JSON -- keep unwrapping (bounded)
  // regardless of how deep the double-encoding went above.
  let guard = 0;
  while (typeof result.reason === "string" && result.reason.trim().startsWith("{") && guard < 10) {
    guard++;
    const fallbackInner = tryParseNestedJson(result.reason);
    const fallbackReason = fallbackInner && typeof fallbackInner.reason === "string" ? fallbackInner.reason : null;
    if (fallbackReason === null) {
      result.reason = "";
      break;
    }
    result.reason = fallbackReason;
  }

  // Normalize placeholder "say" values.
  if (typeof result.say === "string") {
    const normalizedSay = result.say.trim().toLowerCase();
    if (normalizedSay === "null" || normalizedSay === "none" || normalizedSay === "") {
      result.say = null;
    }
  }

  // Same placeholder habit as `say`, seen on buildActions ("null"/"none"/"").
  if (typeof result.buildActions === "string") {
    const normalizedActions = result.buildActions.trim().toLowerCase();
    if (normalizedActions === "null" || normalizedActions === "none" || normalizedActions === "") {
      result.buildActions = null;
    }
  }

  return result;
}
