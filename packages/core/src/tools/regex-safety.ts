/**
 * Best-effort guard against catastrophic-backtracking ("ReDoS") regular expressions supplied as
 * tool arguments by the (untrusted) agent.
 *
 * The dangerous case for this server is a client-supplied pattern that is both COMPILED and
 * EXECUTED on the Node event loop (the `electron_console_logs` `match` filter): a pattern such as
 * `(a+)+$` against a moderately long line backtracks super-linearly and freezes the single-threaded
 * server — and the dispatcher's operation-timeout backstop cannot fire, because that timer is
 * queued on the very event loop the regex is monopolising. JavaScript has no per-call regex
 * timeout, so the only defence without a non-backtracking engine (RE2) is to refuse patterns whose
 * shape admits exponential backtracking before they are ever run.
 *
 * Like the eval keyword blocklist, this is DEFENCE-IN-DEPTH, not a complete decision procedure: it
 * reliably rejects the dominant family — a quantifier nested inside a quantified group, e.g.
 * `(a+)+`, `(a*)*`, `([a-z]+)*`, `(a?a?)+` — which covers the practical attacks, but it does not
 * model every super-linear construct (e.g. alternation overlap like `(a|ab)+`). Combine it with the
 * length cap here and an input-size cap at the call site for the server-side matcher.
 *
 * @module
 */

/** Hard cap on the length of an agent-supplied regular-expression source string. */
export const MAX_USER_REGEX_LENGTH = 1000

const CLASS = String.raw`\[(?:\\.|[^\]\\])*\]`
const TOKEN = String.raw`(?:\\.|${CLASS}|[^()[\]\\|?*+{}])`
/** Repeated groups, skipping escapes and classes: of fixed length (1) or all optional (2). */
const REPEATED_GROUPS = new RegExp(
  String.raw`\\.|${CLASS}|(\((?:\?:)?(?:${TOKEN}(?:\{\d+\})?)*\)(?=[*+{]))|(\((?:\?:)?(?:${TOKEN}\?{1,2}){2,}\)[*+])`,
  'gs',
)

/**
 * Whether `source` nests a quantifier inside a quantified group — the canonical
 * catastrophic-backtracking shape. Walks the pattern once, honouring `\` escapes and `[...]`
 * character classes. A quantifier character counts wherever it appears, so a construct this does
 * not understand is refused. The mark carries into the enclosing group, so `((a+))+` is caught too.
 */
function hasNestedQuantifier(source: string): boolean {
  const isQuantifier = (ch: string | undefined): boolean => ch === '*' || ch === '+' || ch === '{'
  const bodies = [false]
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (ch === '[') {
      i += 1
      while (i < source.length && source[i] !== ']') i += source[i] === '\\' ? 2 : 1
    } else if (ch === '(') {
      bodies.push(false)
    } else if (ch === ')' && bodies.length > 1) {
      if (bodies.pop() === true) {
        if (isQuantifier(source[i + 1])) return true
        bodies[bodies.length - 1] = true
      }
    } else if (isQuantifier(ch)) {
      bodies[bodies.length - 1] = true
    }
    i += ch === '\\' ? 2 : 1
  }
  return false
}

/**
 * Describe why an agent-supplied regex source is unsafe to run, or return `null` when it passes the
 * best-effort checks. Callers reject a non-null reason with `BAD_ARGUMENT` before compiling/running
 * the pattern. The string is safe to surface to the agent (no internals).
 */
export function describeRegexSafety(source: string): string | null {
  if (source.length > MAX_USER_REGEX_LENGTH) {
    return `pattern is too long (${source.length} > ${MAX_USER_REGEX_LENGTH} characters)`
  }
  let repeatsOptional = false
  // A group of fixed length, such as `(?:,\d{3})`, cannot be split two ways: treat it as one token.
  const reduced = source.replace(REPEATED_GROUPS, (text, fixed?: string, optional?: string) => {
    repeatsOptional ||= optional !== undefined
    return fixed === undefined ? text : 'x'
  })
  if (repeatsOptional || hasNestedQuantifier(reduced)) {
    return 'pattern repeats a group whose content also repeats or is all optional (e.g. "(a+)+" or "(a?a?)+"), which can backtrack catastrophically; rewrite it without nested quantifiers'
  }
  return null
}
