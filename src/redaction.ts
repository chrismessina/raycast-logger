/**
 * Redaction utilities for sanitizing sensitive data in logs
 */

const CREDENTIAL_KEYS = new Set([
  "password",
  "pass",
  "pwd",
  "secret",
  "token",
  "auth",
  "authorization",
  "applepassword",
  "key",
  "apikey",
  "accesstoken",
  "apitoken",
  "bearer",
  "clientsecret",
  "refreshtoken",
  "idtoken",
  "oauthtoken",
  "privatekey",
  "signingkey",
]);

const TWO_FACTOR_KEYS = new Set(["code", "otp", "2fa", "twofactor", "verificationcode", "onetimecode"]);

/**
 * Redaction level.
 *
 * - `"standard"` — the default: credential keys, labeled secrets, bearer
 *   tokens, encoded secrets, and credentials in URL userinfo and
 *   credential-named query parameters. Emails are NOT masked: email-shaped
 *   text is not always PII (a Mastodon handle is `user@instance`).
 * - `"strict"` — everything standard does, plus every URL query string and
 *   fragment is replaced by a marker (`?***`, `#***`), and every email address
 *   is partially masked (`u***@example.com`), in free text, inside URLs,
 *   under any key, and in property names. This is a superset: standard runs first, then the strict
 *   passes replace what remains. The query marker exists for the case key-based
 *   rules cannot see — a sensitive value under an unremarkable parameter name
 *   (`?sid=`, `?u=`) — and is opt-in because it removes the query that is
 *   frequently the thing being diagnosed.
 */
export type RedactionLevel = "standard" | "strict";

export interface RedactionOptions {
  /** @default "standard" */
  level?: RedactionLevel;
}

/**
 * Keys whose string values are identifiers. Their values skip ONLY the
 * encoded-secret heuristic (a 20-char username with a digit is not a token);
 * every other string rule still applies, and under strict the email is masked
 * first so no other pass can split it.
 */
const IDENTIFIER_KEYS = new Set(["email", "appleid", "username", "user"]);

const URL_PATTERN = /https?:\/\/[^\s"'<>\])}]+/gi;

function isStrict(options?: RedactionOptions): boolean {
  return options?.level === "strict";
}

/**
 * Terms unambiguous enough to mark a compound key sensitive from ANY segment,
 * not just its head.
 *
 * `authorizationHeader` holds a credential even though its head noun is
 * `header`; so do `tokenValue` and `secretRef`. `key`, `code`, and `value` are
 * excluded because they are heavily overloaded — `cacheKey`, `sortKey`,
 * `publicKey`, `statusCode`, and `apiKeyValue` are not secrets, and masking
 * them would destroy exactly the diagnostics this package exists to preserve
 * (the same failure mode as the old blanket `error.code` masking). They still
 * redact on an exact whole-key match.
 *
 * The cost is accepted deliberately: `cancellationToken` and
 * `refreshTokenExpiresAt` are masked despite not being secrets. Masking a
 * non-secret loses a diagnostic; missing a secret leaks it.
 */
const CREDENTIAL_ANYWHERE = new Set([
  "password",
  "passwd",
  "secret",
  "token",
  "apikey",
  "accesstoken",
  "apitoken",
  "refreshtoken",
  "idtoken",
  "oauthtoken",
  "clientsecret",
  "privatekey",
  "signingkey",
  "credential",
  "credentials",
  "authorization",
]);

/**
 * Terms that qualify ONLY as a compound key's head noun.
 *
 * `DB_PASS` and `DB_AUTH` are ubiquitous environment names, and leaking one is
 * worse than losing the diagnostic value of a field like `firstPass` or
 * `boardingPass` that happens to end the same way. Kept separate from
 * CREDENTIAL_ANYWHERE so `passThrough` and `authFlow` stay untouched.
 */
const CREDENTIAL_HEAD_ONLY = new Set(["pass", "pwd", "auth"]);

/**
 * Treat camelCase, snake_case, kebab-case, and space-separated key spellings
 * consistently without broad substring matching (for example, `tokenizer`
 * must not be treated as `token`).
 */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[\s_-]+/g, "");
}

/**
 * Split a key into its component words across snake_case, kebab-case, spaces,
 * and camelCase boundaries. `NPM_TOKEN` -> ["npm", "token"];
 * `myApiKeyValue` -> ["my", "api", "key", "value"].
 */
function keySegments(key: string): string[] {
  return (
    key
      // `dbPassword` -> `db Password`
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      // `DBPassword` -> `DB Password`, `HTTPAuthorizationHeader` -> `HTTP Authorization Header`.
      // Without this an ACRONYM prefix stayed glued to the head noun, so
      // `DBPassword` and `NPMToken` were single segments and never matched.
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      // `.` and `+` split too: a dotted path like `config.token`, and a URL
      // parameter name that arrived as `access+token` (a form-encoded space, or
      // a decoded `%2B`) which would otherwise stay one unrecognized segment.
      .split(/[\s_.+-]+/)
      .filter(Boolean)
      .map((segment) => segment.toLowerCase())
  );
}

function isCredentialKey(key: string): boolean {
  if (CREDENTIAL_KEYS.has(normalizeKey(key))) return true;

  // A compound key is sensitive when its HEAD noun is. English compounds put
  // the head last, so `NPM_TOKEN` is a token but `apiKeyValue` is a value.
  //
  // The head is checked as both the final segment and the final TWO segments
  // joined, because the terms themselves are compounds: `MY_API_KEY` splits to
  // ["my","api","key"], whose head is the two-word term "apikey". Checking only
  // the last segment would miss it, since bare "key" never qualifies.
  const segments = keySegments(key);

  // A key with no delimiters and no case transitions — `DBPASSWORD`, `NPMTOKEN`,
  // `mysecret` — cannot be segmented, so the head-noun rules below never see it.
  // Fall back to a suffix test against the unambiguous terms only. `key`,
  // `pass`, `auth`, and `code` are not in that set, so `monkey`, `bypass`, and
  // `compass` stay readable; `tokenizer` does not end with a term at all.
  if (segments.length < 2) {
    const normalized = normalizeKey(key);
    return [...CREDENTIAL_ANYWHERE].some(
      (term) => normalized.length > term.length && normalized.endsWith(term),
    );
  }

  const head = segments[segments.length - 1];
  const headPair = segments.slice(-2).join("");
  if (CREDENTIAL_HEAD_ONLY.has(head) || CREDENTIAL_HEAD_ONLY.has(headPair)) return true;
  if (CREDENTIAL_ANYWHERE.has(headPair)) return true;
  // An unambiguous credential word anywhere in the key, for names whose head
  // noun is a container rather than the secret itself (`authorizationHeader`).
  return segments.some((segment) => CREDENTIAL_ANYWHERE.has(segment));
}

/**
 * Label matcher for the message-level rules: ANY identifier-shaped key.
 *
 * This is deliberately permissive, because the decision of whether a key is
 * sensitive belongs to `isCredentialKey()` — the SAME function the structured
 * path uses. An earlier version hardcoded a large alternation of credential
 * words here, which guaranteed the two public paths would disagree, and they
 * did in both directions:
 *
 *   - `tokenValue=x` and `authorizationHeader=x` masked as object keys but
 *     leaked in messages, because the alternation only recognized
 *     delimiter-separated labels.
 *   - `cache_key=x` masked in messages but stayed readable as an object key,
 *     because the alternation listed bare `key` while the compound-key policy
 *     deliberately excludes it.
 *
 * Matching every identifier and deferring the policy to one function makes
 * those disagreements structurally impossible. It also removes the bounded
 * prefix group entirely, and with it both the ReDoS surface that group created
 * and the hard false-negative boundary at its repetition limit.
 *
 * `tokenizer` is still safe: the whole identifier is tested, and
 * `isCredentialKey("tokenizer")` is false.
 *
 * `(?=(X))\N` is the JavaScript idiom for an ATOMIC group: the lookahead
 * matches X, and the backreference re-consumes exactly what it captured, so the
 * engine cannot backtrack into a shorter identifier. That matters because `-`
 * is in the character class — without it, `"a-".repeat(30000)` became one
 * enormous identifier that the engine re-split at every position hunting for a
 * following `:`/`=`, taking seconds.
 *
 * The `{0,511}` bound is a SEPARATE concern from backtracking, and it is not
 * free to remove. The atomic lookahead captures at every starting position, so
 * on input where the pattern fails everywhere — a long delimiter chain with no
 * quoted assignment — an uncapped capture costs O(n) per position and took
 * ~1.0 SECONDS on a 60 KB string. Capping the capture makes that per-position
 * cost constant: 37ms at 512, 7ms at 128.
 *
 * KNOWN LIMITATION: a credential key longer than 512 characters is masked in
 * structured data (which has no length limit) but not in a message string.
 * That boundary is deliberate and documented rather than removed, because the
 * alternative is a one-second CPU cost on adversarial input. No real key name
 * approaches 512 characters; an earlier 128 was tight enough to be worth
 * raising, and this is not.
 */
const CREDENTIAL_LABEL = "[A-Za-z_](?=([A-Za-z0-9_.-]{0,511}))\\3";

/*
 * Both patterns below are module-level `g`-flagged RegExp objects reused across
 * every call, which normally invites a `lastIndex` bug: a stateful regex that
 * resumes mid-string produces intermittent, input-order-dependent redaction.
 *
 * They are safe ONLY because both are used exclusively with `String.replace()`,
 * which sets `lastIndex` to 0 before matching and resets it afterward.
 *
 * If either is ever used with `.test()`, `.exec()`, or `.matchAll()`, that
 * guarantee disappears and redaction becomes nondeterministic. Reset
 * `lastIndex` explicitly or build a local copy at the call site.
 */

/*
 * Group numbering for both patterns (group 3 is the atomic lookahead inside
 * CREDENTIAL_LABEL and is never read):
 *   1 = optional surrounding quote   2 = label   4 = delimiter
 *   QUOTED additionally: 5 = value quote, 6 = inner value
 *   BARE additionally:   5 = value
 */

/** `key: "quoted value"` — masks inside the quotes, preserving the quoting. */
const QUOTED_CREDENTIAL_ASSIGNMENT = new RegExp(
  `(["']?)\\b(${CREDENTIAL_LABEL})\\b\\1(\\s*[:=]\\s*)(["'])((?:\\\\.|(?!\\5)[^\\\\\\r\\n])*)\\5`,
  "gi",
);

/** `key=bare-value` — masks to the next delimiter. */
const BARE_CREDENTIAL_ASSIGNMENT = new RegExp(
  `(["']?)\\b(${CREDENTIAL_LABEL})\\b\\1(\\s*[:=]\\s*)([^\\s&,;"')\\]}]+)`,
  "gi",
);

/**
 * Mask `key = value` pairs whose key is a credential, leaving every other pair
 * byte-identical.
 *
 * A non-credential pair RECURSES into its own value rather than passing it
 * through. Matching consumes the value, so without this an innocuous outer
 * label swallowed a nested credential and hid it completely:
 *
 *   "Error: token=secret"
 *
 * matched label `Error` with value `token=secret`, and since `Error` is not a
 * credential the whole thing was returned untouched. That is exactly the shape
 * of a stack trace's first line, so real thrown errors leaked.
 */
function maskCredentialAssignments(text: string, depth = 0): string {
  // Each level strips one `key=` from the front of a chained assignment, so the
  // depth needed equals the nesting of `=`. A bound of 4 let
  // `a=b=c=d=e=token=SECRET` through: five innocuous labels exhausted the
  // budget before the credential was reached. 24 is far past any real log line,
  // and every level operates on a strictly shorter string.
  if (depth > 24) return text;

  let output = text.replace(
    QUOTED_CREDENTIAL_ASSIGNMENT,
    (
      _match,
      quote: string,
      label: string,
      _atomic: string,
      delimiter: string,
      valueQuote: string,
      inner: string,
    ) => {
      const masked = isCredentialKey(label) ? "***" : maskCredentialAssignments(inner, depth + 1);
      return `${quote}${label}${quote}${delimiter}${valueQuote}${masked}${valueQuote}`;
    },
  );

  output = output.replace(
    BARE_CREDENTIAL_ASSIGNMENT,
    (_match, quote: string, label: string, _atomic: string, delimiter: string, value: string) => {
      const masked = isCredentialKey(label) ? "***" : maskCredentialAssignments(value, depth + 1);
      return `${quote}${label}${quote}${delimiter}${masked}`;
    },
  );

  return output;
}

/** Does this text contain a `key=value` pair whose key is a credential? */
function carriesCredentialParameter(text: string): boolean {
  for (const pair of text.split(/[?&#;]/)) {
    const equals = pair.indexOf("=");
    if (equals <= 0) continue;
    if (isCredentialKey(pair.slice(0, equals))) return true;
  }
  return false;
}

/**
 * Does this percent-encoded parameter value decode to something carrying a
 * credential-named parameter of its own?
 *
 * Decoding is applied repeatedly because a value can be encoded more than once,
 * and EVERY form is scanned — including the original — so a credential visible
 * at any layer is caught. The scan is plain string splitting rather than a
 * recursive `redactUrl` call, so there is no mutual recursion and a decoded
 * fragment without a scheme is still inspected.
 *
 * There is no natural number of encoding layers, so the cap is a safety net
 * rather than a policy: the loop already exits as soon as decoding stops
 * changing the string, and each round is strictly shorter than the last.
 * Successive limits of 3 and 8 were both defeated by simply adding a layer, so
 * the cap is set high enough that reaching it is pathological, not adversarial.
 */
function decodedCarriesCredential(rawValue: string): boolean {
  let current = rawValue;
  for (let round = 0; round < 32; round++) {
    if (carriesCredentialParameter(current)) return true;

    let decoded: string;
    try {
      decoded = decodeURIComponent(current.replace(/\+/g, " "));
    } catch {
      // A single malformed escape (`%ZZ`) must not disable inspection of the
      // rest — that let `...%3Faccess_token%3DSECRET%ZZ` through untouched.
      // Decode the well-formed escapes individually and keep going.
      decoded = current.replace(/%[0-9A-Fa-f]{2}/g, (escape) => {
        try {
          return decodeURIComponent(escape);
        } catch {
          return escape;
        }
      });
    }
    if (decoded === current) return false;
    current = decoded;
  }
  return carriesCredentialParameter(current);
}

/**
 * Redact credentials inside a URL while preserving its original formatting.
 * Using string slices rather than serializing through `URL` avoids harmless
 * normalization changes to ports, escapes, query order, and punctuation.
 */
function redactUrl(input: string, strict = false): string {
  const schemeEnd = input.indexOf("://") + 3;
  if (schemeEnd < 3) return input;

  let output = input;
  const authorityEndOffset = output.slice(schemeEnd).search(/[/?#]/);
  const authorityEnd = authorityEndOffset === -1 ? output.length : schemeEnd + authorityEndOffset;
  const authority = output.slice(schemeEnd, authorityEnd);
  const at = authority.lastIndexOf("@");

  if (at !== -1) {
    const userInfo = authority.slice(0, at);
    const host = authority.slice(at + 1);
    const maskedUserInfo = userInfo.includes(":") ? "***:***" : "***";
    output = `${output.slice(0, schemeEnd)}${maskedUserInfo}@${host}${output.slice(authorityEnd)}`;
  }

  // `?` and `;` are treated as parameter separators alongside `&` and `#`, and
  // are excluded from key and value runs. Without that, a nested URL swallowed
  // its own query string as part of the outer parameter's value:
  //
  //   ?redirect=https://idp.test/cb?access_token=LEAK
  //
  // matched as key `redirect` — not a credential — leaving the embedded
  // `access_token` fully visible. Semicolon-delimited parameters (`?a=1;token=x`)
  // hid the same way. Splitting on both makes each nested pair its own match.
  output = output.replace(
    /([?&#;])([^=&#;?]+)=([^&#;?]*)/g,
    (match, separator: string, rawKey: string, rawValue: string) => {
      let key = rawKey;
      try {
        key = decodeURIComponent(rawKey.replace(/\+/g, " "));
      } catch {
        // A malformed escape must never make logging throw. The undecoded key
        // still gets checked, and later string rules provide a second chance.
      }
      if (isCredentialKey(key)) return `${separator}${rawKey}=***`;

      // A percent-ENCODED nested URL hides its own query from the separator
      // split above, because `%3F` and `%26` are ordinary characters here:
      //
      //   ?redirect=https%3A%2F%2Fidp.test%2Fcb%3Faccess_token%3DLEAK
      //
      // Decode the value and inspect the parameters it carries. If any of them
      // is credential-named, mask the WHOLE value rather than re-encoding a
      // partial fix — re-encoding cannot faithfully reproduce the caller's
      // original escaping, and a half-rewritten URL is worse than a masked one.
      if (rawValue && rawValue.includes("%") && decodedCarriesCredential(rawValue)) {
        return `${separator}${rawKey}=***`;
      }
      return match;
    },
  );
  if (!strict) return output;

  // Strict: replace the whole query and the whole fragment with markers,
  // independently. The fragment is everything from the first `#`; the query is
  // everything from the first `?` that precedes it. A nested URL inside the
  // query is query content and disappears with it. Userinfo and path are
  // untouched, and the standard masking above has already run, so this is a
  // superset of standard rather than a replacement for it.
  const hash = output.indexOf("#", schemeEnd);
  const queryEnd = hash === -1 ? output.length : hash;
  const question = output.indexOf("?", schemeEnd);
  const hasQuery = question !== -1 && question < queryEnd;
  const base = output.slice(0, hasQuery ? question : queryEnd);
  return `${base}${hasQuery ? "?***" : ""}${hash === -1 ? "" : "#***"}`;
}

/** The strict URL pass alone, for values that otherwise skip string redaction. */
function redactUrlsStrictly(input: string): string {
  return input.replace(URL_PATTERN, (match) => redactUrl(match, true));
}

/**
 * Does this base64-candidate run look like a path rather than an encoded value?
 *
 * Two signals, both cheap and both rare in real base64:
 *  - it starts with `/` — an absolute filesystem or REST path;
 *  - a slash-delimited segment of four or more characters is entirely
 *    lowercase letters (`getmeili`, `bookmarks`, `karakeep`). Random base64
 *    hits an all-lowercase run of four at roughly (26/64)^4, so this
 *    misclassifies a genuine secret about 1.7% of the time versus the ~40-63%
 *    of secrets that a bare "contains a slash" test would have released.
 */
function looksLikePath(candidate: string): boolean {
  return (
    candidate.startsWith("/") ||
    candidate.split("/").some((segment) => segment.length >= 4 && /^[a-z]+$/.test(segment))
  );
}

function redactLikelyEncodedSecrets(input: string, original: string): string {
  // A pure digit run is usually an identifier, not hex. Requiring both a digit
  // and an A-F character keeps hashes covered without destroying long IDs.
  let output = input.replace(
    /(?<![A-Za-z0-9])[A-Fa-f0-9]{32,}(?![A-Za-z0-9])/g,
    (candidate) => (/\d/.test(candidate) && /[A-Fa-f]/.test(candidate) ? "***" : candidate),
  );

  // It is impossible to distinguish an unpadded, letters-only base64 value
  // from an ordinary word. Restrict the heuristic to valid four-character
  // blocks with at least one base64 signal (digit, +, or padding) and at
  // least one letter. Key- and label-based rules still mask ambiguous tokens.
  //
  // `/` is both a base64 body character and — before this guard — counted as
  // the "has a non-letter" signal, so any unbroken run of path characters at
  // least 20 long and divisible by four was masked: REST paths, filesystem
  // paths, and Docker image names all disappeared into `***`. Whether a path
  // was masked depended on its length mod 4, which is why it looked random.
  //
  // Skipping every `/`-bearing candidate fixes the paths but is far too broad:
  // standard-alphabet base64 contains a literal `/` roughly 40% of the time
  // (63% at PEM line length), so it silently unmasked AWS secret access keys,
  // `Authorization: Basic <b64>` values, and PEM bodies — none of which any
  // earlier pass covers. `Authorization:` in particular looks protected but is
  // not: the label rule stops its value at the first whitespace (`Basic`).
  //
  // So discriminate on PATH SHAPE rather than on the mere presence of a slash.
  // Dropping `/` from the signal test alone would not work either — `/api/v1/…`
  // still carries the digit in `v1`.
  //
  // `_` and `-` (the base64url alphabet) used to act as boundaries, so a
  // 21-char nanoid with a separator at either end left a 20-char run — a valid
  // four-group length — and was masked: `_aB3…mN` became `_***`. A token made
  // only of base64url characters and containing `_` or `-` is now judged whole
  // (see `isLikelyBase64UrlSecret`). Every other token — no separator, or one
  // that also holds `+`, `/` or `=` (padded base64 beside a `_`, a
  // `proj-app/docker-compose` path) — gets exactly the per-run judgment above,
  // so its output is unchanged from 1.5.0. The token class admits `=` anywhere
  // for that reason: `prefix_<b64>==_suffix` must reach the per-run rule.
  //
  // A token touching `*` is a remainder: an earlier pass (hex, 2FA, a labeled
  // secret) already masked part of the original token. Such a token gets the
  // 1.5.0 judgment, so `<hex>_<b64>` still prints as `***_***`.
  //
  // The nanoid exemption is decided against the caller's ORIGINAL input, never
  // the working text: it applies only when the token is the entire string and
  // no earlier pass changed a character. Inside the working text a token's
  // length says nothing about the original, because earlier passes (a URL
  // placeholder, a mask) can cut a longer secret down to a 4n+1 remainder:
  // `<20 chars>-https://h/p` left `<20 chars>-` beside the placeholder.
  const wholeInputIsToken = output === original;
  return output.replace(
    /(?<![A-Za-z0-9+/=_-])[A-Za-z0-9+/=_-]{20,}(?![A-Za-z0-9+/=_-])/g,
    (token: string, offset: number, whole: string) => {
      const touchesMask = whole[offset - 1] === "*" || whole[offset + token.length] === "*";
      if (touchesMask || !/[_-]/.test(token) || !/^[A-Za-z0-9_-]+$/.test(token)) return redactBase64Runs(token);
      if (wholeInputIsToken && token === whole && isNanoidLength(token)) return token;
      return redactBase64Runs(token) !== token ? "***" : token;
    },
  );
}

function redactBase64Runs(text: string): string {
  return text.replace(
    /(?<![A-Za-z0-9+/=])(?:[A-Za-z0-9+/]{4}){5,}(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?(?![A-Za-z0-9+/=])/g,
    (candidate) =>
      !looksLikePath(candidate) && /[A-Za-z]/.test(candidate) && /[0-9+/=]/.test(candidate)
        ? "***"
        : candidate,
  );
}

/**
 * A token of base64url characters that contains `_` or `-` is judged whole.
 *
 * Eligibility is exactly 1.5.0's: the token is masked only if the per-run rule
 * would mask some part of it. That keeps every identifier 1.5.0 left readable
 * readable (UUIDs, slugs, `myComponentVersion2024_debug`). An eligible token
 * is masked WHOLE, not just the run: 1.5.0 printed a 43-character key as
 * `aB3…9o-***`, 23 characters visible.
 *
 * One exemption: unpadded base64url is never one character past a
 * four-character group, so a length of 4n+1 is not an encoding, and 21, the
 * nanoid default, is exactly that. It applies only when the token is the
 * caller's entire, unmodified string (see `redactLikelyEncodedSecrets`).
 */
function isNanoidLength(token: string): boolean {
  return token.length % 4 === 1;
}

/**
 * Mask email addresses, showing only first character and domain
 * @param text Text containing potential email addresses
 * @returns Text with masked emails
 * @example "user@example.com" → "u***@example.com"
 */
function maskEmail(text: string): string {
  // Use a proper email regex that won't greedily match URL schemes/paths
  // The (?<![A-Za-z0-9._%+-]) negative lookbehind ensures we start at the beginning of the email
  return text.replace(
    /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-])([A-Za-z0-9._%+-]*)(@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g,
    (_m, p1: string, _p2: string, p3: string) => `${p1}***${p3}`,
  );
}

/**
 * Redact sensitive information from strings
 * @param input String that may contain sensitive data
 * @returns Sanitized string with sensitive data redacted
 */
export function redactString(input: string, options?: RedactionOptions): string {
  return redactStringWith(input, options, true);
}

function redactStringWith(input: string, options: RedactionOptions | undefined, encoded: boolean): string {
  // Preserve URLs by replacing them with placeholders after scrubbing URL
  // credentials. This keeps benign paths out of the encoded-secret heuristics.
  const strict = isStrict(options);
  const urlPlaceholders: string[] = [];
  let placeholderPrefix = "\uE000RAYCAST_LOGGER_URL_";
  while (input.includes(placeholderPrefix)) placeholderPrefix += "_";
  let s = input.replace(URL_PATTERN, (match) => {
    // The email rule below never sees placeholder text, so under strict it is
    // applied to the URL here: `https://h/u/alice@example.com` keeps its path
    // under the query marker, and the email in it would otherwise survive.
    const url = redactUrl(match, strict);
    urlPlaceholders.push(strict ? maskEmail(url) : url);
    return `${placeholderPrefix}${urlPlaceholders.length - 1}\uE001`;
  });

  // Apply redactions without touching the placeholders.
  s = s.replace(/\b(bearer)(\s+)[^\s"']+/gi, "$1$2***");

  // Preserve the original key spelling, delimiter, whitespace, and optional
  // quotes so JSON-ish and line-oriented logs remain structurally useful.
  // The label pattern matches ANY identifier; isCredentialKey decides, so the
  // message path and the structured path cannot disagree.
  s = maskCredentialAssignments(s);
  // Mask a labeled 2FA/OTP code.
  //
  // The label and the digits are allowed to be separated by a few filler words,
  // because the natural-prose form is exactly how these arrive: an SMS reads
  // "Your verification code is 123456", not "code: 123456". Requiring the digits
  // to sit immediately after the label let the most common real-world shape
  // through untouched.
  //
  // `\d{4,8}(?!\d)` rather than `\d{4,8}`: without the guard, a longer run like
  // `1234567890` matched only its first 8 digits and left "90" visible — a
  // partial mask that reads as a full one. Now a 9+ digit run is not treated as
  // a 2FA code at all (the credential rules below still cover it).
  // `\b` on BOTH sides of the label: without a left boundary, "decode",
  // "barcode" and "encoded" all matched their trailing "code" and masked an
  // unrelated number — e.g. "decode 12345678 bytes" became "decode ****** bytes".
  s = s.replace(
    /(\b(?:code|2fa|two[-_\s]?factor|otp)\b(?:\s+\w+){0,3}\s*[:=\s]\s*)(\d{4,8})(?!\d)/gi,
    (_m, p1: string) => `${p1}******`,
  );
  // Mask likely encoded secrets while preserving ordinary words and IDs.
  if (encoded) s = redactLikelyEncodedSecrets(s, input);
  // Emails are strict-only: email-shaped text is not always PII.
  if (strict) s = maskEmail(s);

  // Restore only placeholders created in this invocation. A caller-provided
  // string that resembles an old placeholder must remain byte-identical.
  // One pass rather than one split/join per URL: the per-URL loop rescanned
  // the whole string each time and crossed 100ms on a 60KB string of URLs.
  const restore = new RegExp(`${placeholderPrefix}(\\d+)\uE001`, "g");
  s = s.replace(restore, (_m, index: string) => urlPlaceholders[Number(index)]);

  return s;
}

/**
 * Redact a single PRIMITIVE value based on its key name.
 *
 * This is the per-value policy called by `safeTree` and `redactValueByKey`.
 * It does not recurse; traversal is the walker's job, and the walker never
 * uses `JSON.stringify` — see the `safeTree` doc comment for why.
 */
export function redactByKey(key: string, value: unknown, options?: RedactionOptions): unknown {
  if (value == null) return value;
  const k = normalizeKey(key);

  // Credential keys are sensitive regardless of whether their runtime value
  // happens to be a string, number, bigint, boolean, or nested object.
  // Uses isCredentialKey (not the bare exact-match set) so compound
  // environment-style names like `NPM_TOKEN` are covered for primitives too.
  if (isCredentialKey(key)) return "***";

  if (typeof value === "string") {
    // Redact 2FA codes — but only values that actually LOOK like one.
    //
    // `code` is heavily overloaded. `error.code` is `ENOENT`, `ECONNREFUSED`,
    // `validation`, `rate_limited` — never a secret. Blanket-masking the key
    // turned the single most diagnostic field of an error object into
    // `******`, producing log lines like
    // `{ name: 'DownloadError', code: '******' }`. That is worse than dropping
    // the field: it looks like something was captured when nothing was.
    //
    // A real 2FA/OTP code is short and numeric — exactly what the string-level
    // rule above already encodes (`/(?:code|otp)\s*[:=\s]+(\d{4,8})/`). Hold
    // this branch to the same standard: mask 4–8 digits, leave symbolic codes
    // readable, and still run the generic string redaction so an embedded
    // token in an unusual `code` value is caught.
    if (TWO_FACTOR_KEYS.has(k)) {
      return /^\d{4,8}$/.test(value.trim()) ? "******" : redactString(value, options);
    }
    if (IDENTIFIER_KEYS.has(k)) {
      return redactStringWith(isStrict(options) ? maskEmail(value) : value, options, false);
    }
    // Apply string redaction for other values
    return redactString(value, options);
  }

  if (typeof value === "number") {
    // Redact numeric codes
    if (TWO_FACTOR_KEYS.has(k)) return 0;
    return value;
  }

  if (typeof value === "bigint" && TWO_FACTOR_KEYS.has(k)) return 0;

  // Objects and arrays are the walker's job; return them untouched here.
  return value;
}

const MAX_DEPTH = 12;
const MAX_OBJECT_ENTRIES = 200;
const MAX_ARRAY_ENTRIES = 500;

/**
 * Attach a walked value as a true OWN property.
 *
 * Plain assignment cannot be used: `record["__proto__"] = value` invokes the
 * inherited `__proto__` setter and reparents the result object instead of
 * creating a property on it, so a logged payload carrying a `__proto__` key
 * silently mutated the prototype of the object handed back to the console.
 * `defineProperty` always creates an own data property, whatever the name.
 */
/**
 * The property name to EMIT. Classification always uses the original name;
 * under strict, a name that is itself a URL has its query and fragment masked
 * (`{ "https://h/p?sid=x": … }`), and any email in a name is masked. Two names differing only in query collapse
 * to one; the later one wins, which is the accepted strict trade.
 */
function emittedKey(property: string, options?: RedactionOptions): string {
  return isStrict(options) ? maskEmail(redactUrlsStrictly(property)) : property;
}

function defineEntry(record: Record<string, unknown>, property: string, value: unknown): void {
  Object.defineProperty(record, property, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Flatten an Error into a plain record, preserving the fields that make an
 * error diagnostic while routing every value through the redacting walker.
 */
function errorToTree(
  error: Error,
  seen: WeakSet<object>,
  depth: number,
  options?: RedactionOptions,
): Record<string, unknown> {
  const source = error as Error & { cause?: unknown; errors?: unknown };
  const record: Record<string, unknown> = {
    name: redactString(String(source.name ?? "Error"), options),
    message: redactString(String(source.message ?? ""), options),
  };
  if (source.stack) record.stack = redactString(String(source.stack), options);

  // `name`/`message`/`stack` are normally non-enumerable, but a subclass that
  // assigns `this.name` in its constructor makes them own enumerable keys.
  // Skip those so the redacted versions above are not overwritten with raw ones.
  //
  // Bounded by MAX_OBJECT_ENTRIES like any other object: an Error carrying a
  // very large number of own properties would otherwise walk all of them.
  const keys = Object.keys(source).filter(
    (property) => property !== "name" && property !== "message" && property !== "stack",
  );
  for (const property of keys.slice(0, MAX_OBJECT_ENTRIES)) {
    defineEntry(
      record,
      emittedKey(property, options),
      safeTree(property, (source as unknown as Record<string, unknown>)[property], seen, depth + 1, options),
    );
  }
  if (keys.length > MAX_OBJECT_ENTRIES) {
    record["[truncated]"] = `${keys.length - MAX_OBJECT_ENTRIES} more entries`;
  }
  if (source.cause !== undefined) record.cause = safeTree("cause", source.cause, seen, depth + 1, options);
  if (source.errors !== undefined) record.errors = safeTree("errors", source.errors, seen, depth + 1, options);
  return record;
}

/**
 * Build a redacted, plain-data copy of a value WITHOUT serializing through
 * `JSON.stringify`.
 *
 * `JSON.stringify` invokes `toJSON()` before handing anything to its replacer,
 * so a value could move a credential onto an innocent-looking key and defeat
 * key-based redaction entirely:
 *
 *   { password: "secret", toJSON() { return { note: this.password } } }
 *
 * The replacer only ever saw `{ note: "secret" }` — key `note`, not a
 * credential — and the secret was logged verbatim. The same mechanism let an
 * Error subclass with `toJSON` bypass Error flattening, and made the old
 * BigInt retry serialize a SECOND, different `toJSON()` snapshot after the
 * first attempt threw.
 *
 * Walking the value ourselves closes all three: `toJSON` is never called, so a
 * value cannot restructure itself out of redaction. Built-ins whose `toJSON`
 * carried real meaning (Date, URL) are handled explicitly below.
 *
 * Getters ARE still invoked, matching v1 behavior; a throwing getter propagates
 * and is converted to a withheld marker by the caller.
 */
function safeTree(
  key: string,
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
  options?: RedactionOptions,
): unknown {
  if (value === null || value === undefined) return value;

  // The credential-key guard runs FIRST, before any type dispatch. Placing it
  // after the primitive branches meant only string/number/boolean values
  // (which route through redactByKey) were masked: `{ token: 123n }`,
  // `{ token: Symbol("s") }`, and `{ token: namedFn }` each converted
  // themselves to text and returned before the guard was ever reached,
  // contradicting the documented "regardless of runtime type" contract.
  if (isCredentialKey(key)) return "***";

  const type = typeof value;
  if (type === "bigint") {
    return TWO_FACTOR_KEYS.has(normalizeKey(key)) ? 0 : `${value as bigint}n`;
  }
  if (type === "string" || type === "number" || type === "boolean") {
    return redactByKey(key, value, options);
  }
  if (type === "function") {
    // The name is attacker-controllable, so redact it like any other text.
    const name = (value as { name?: string }).name;
    return name ? `[Function: ${redactString(String(name), options)}]` : "[Function]";
  }
  if (type === "symbol") return redactString(String(value as symbol), options);
  if (type !== "object") return redactString(String(value), options);

  const object = value as object;
  if (seen.has(object)) return "[Circular]";
  if (depth >= MAX_DEPTH) return "[Truncated: max depth reached]";

  seen.add(object);
  try {
    if (object instanceof Error) return errorToTree(object, seen, depth, options);

    // Built-ins are read through their INTRINSIC prototype methods rather than
    // the instance's own. A subclass overriding `toISOString`, an object with
    // an own `toString`, or a URL with an own `href` getter would otherwise
    // hand us an arbitrary attacker-chosen string that bypassed redaction
    // entirely. Calling the prototype method directly ignores the override,
    // and the result is still passed through redactString.
    if (object instanceof Date) {
      const time = Date.prototype.getTime.call(object);
      return Number.isNaN(time) ? "[Invalid Date]" : Date.prototype.toISOString.call(object);
    }
    if (object instanceof RegExp) {
      let text = RegExp.prototype.toString.call(object);
      if (isStrict(options)) {
        // toString escapes every `/` in the source, which hides a URL from the
        // extractor. Work on the source between the delimiters: unescape, run
        // the strict URL pass, re-escape. Lossless, because every `/` in the
        // source was escaped and the marker contains none.
        // A `/` inside a character class is NOT escaped by toString, so the
        // round trip is only lossless when the pass changed something; keep
        // the original representation otherwise.
        const end = text.lastIndexOf("/");
        const body = text.slice(1, end).replace(/\\\//g, "/");
        const masked = redactUrlsStrictly(body);
        if (masked !== body) text = `/${masked.replace(/\//g, "\\/")}${text.slice(end)}`;
      }
      return redactString(text, options);
    }
    if (typeof URL !== "undefined" && object instanceof URL) {
      const href = Object.getOwnPropertyDescriptor(URL.prototype, "href")?.get?.call(object);
      return redactString(String(href ?? "[URL]"), options);
    }
    // Map and Set serialize to `{}` under JSON.stringify, which is what v1
    // emitted. Keep that rather than newly exposing their contents.
    if (object instanceof Map || object instanceof Set) return {};

    if (Array.isArray(object)) {
      const limit = Math.min(object.length, MAX_ARRAY_ENTRIES);
      const items: unknown[] = [];
      for (let index = 0; index < limit; index++) {
        items.push(safeTree(String(index), object[index], seen, depth + 1, options));
      }
      if (object.length > limit) items.push(`[Truncated: ${object.length - limit} more entries]`);
      return items;
    }

    const record: Record<string, unknown> = {};
    const keys = Object.keys(object);
    const limit = Math.min(keys.length, MAX_OBJECT_ENTRIES);
    for (let index = 0; index < limit; index++) {
      const property = keys[index];
      defineEntry(
        record,
        emittedKey(property, options),
        safeTree(property, (object as Record<string, unknown>)[property], seen, depth + 1, options),
      );
    }
    if (keys.length > limit) record["[truncated]"] = `${keys.length - limit} more entries`;
    return record;
  } finally {
    // Path-scoped rather than global, so the same object appearing twice in a
    // tree is rendered twice instead of being falsely reported as a cycle.
    seen.delete(object);
  }
}

/**
 * Fixed text. It used to interpolate `Object.prototype.toString(value)`, but
 * that is a `Symbol.toStringTag` getter — caller-controlled text on the one
 * path that exists because the value could not be trusted — and redacting it
 * still leaked through the URL extractor's known boundaries. So nothing from
 * the value is emitted.
 */
export const WITHHELD = "[unserializable value — withheld to avoid logging unredacted data]";

function redactedClone(key: string, value: object, options?: RedactionOptions): unknown {
  try {
    return safeTree(key, value, new WeakSet<object>(), 0, options);
  } catch {
    return WITHHELD;
  }
}

/**
 * Redact values based on their key names
 * @param key The property key name
 * @param value The value to potentially redact
 * @returns Redacted value if key indicates sensitive data
 */
export function redactValueByKey(key: string, value: unknown, options?: RedactionOptions): unknown {
  if (value == null) return value;

  // For objects, walk a redacted plain-data copy.
  if (typeof value === "object") {
    if (isCredentialKey(key)) return "***";
    return redactedClone(key, value, options);
  }

  // For primitives, use the key-based redaction directly
  return redactByKey(key, value, options);
}

/**
 * Sanitize an array of arguments for safe logging
 * @param args Array of arguments that may contain sensitive data
 * @returns Sanitized array safe for logging
 */
export function sanitizeArgs(args: unknown[], options?: RedactionOptions): unknown[] {
  return args.map((arg) => {
    if (typeof arg === "string") return redactString(arg, options);
    if (typeof arg === "object" && arg !== null) {
      // Never return the original object on failure: callers trust this
      // function precisely because it must not fail open.
      return redactedClone("", arg, options);
    }
    if (typeof arg === "bigint") return `${arg}n`;
    // A function's name and a symbol's description are caller text that the
    // console would print verbatim; render them the way the walker does.
    // A function's `name` is a getter the caller controls, so it goes through
    // the guarded clone and is withheld if it throws.
    if (typeof arg === "function") return redactedClone("", arg, options);
    if (typeof arg === "symbol") return redactString(String(arg), options);
    return arg;
  });
}
