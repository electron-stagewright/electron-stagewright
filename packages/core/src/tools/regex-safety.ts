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

/**
 * How many ways a bounded repetition such as `(\d{1,3}\.){3}` may split its input. Above this the
 * pattern counts as unbounded; the common IPv4, IPv6, and digit-group patterns stay below it.
 */
const MAX_BOUNDED_WAYS = 100_000

/** The quantifier at `index` (`*`, `+`, `?`, or `{n,m}`, with its lazy `?`), if there is one. */
function readQuantifier(
  source: string,
  index: number,
): { readonly min: number; readonly max: number; readonly end: number } | undefined {
  const braces = /\{(\d+)(,(\d*))?\}/y
  braces.lastIndex = index
  const counted = braces.exec(source)
  let min = 0
  let max = Number.POSITIVE_INFINITY
  let end = index + 1
  if (counted !== null) {
    min = Number(counted[1])
    if (counted[2] === undefined) max = min
    else if (counted[3] !== '') max = Number(counted[3])
    end = index + counted[0].length
  } else if (source[index] === '+') min = 1
  else if (source[index] === '?') max = 1
  else if (source[index] !== '*') return undefined
  return { min, max, end: source[end] === '?' ? end + 1 : end }
}

/**
 * Whether `source` repeats a group whose body can itself match in many ways — the canonical
 * catastrophic-backtracking shape. Walks the pattern once, honouring `\` escapes and `[...]`
 * character classes, multiplying per group the lengths each quantified token allows; a fixed `{n}`
 * allows one. The count carries into the enclosing group, so `((a+))+` is caught too.
 */
function hasNestedQuantifier(source: string): boolean {
  const ways = [1]
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    let tokenWays = 1
    if (ch === '(') {
      ways.push(1)
      i += source[i + 1] === '?' ? 2 : 1 // the `?` of `(?:`, `(?=` or `(?<name>` is not a quantifier
      continue
    }
    if (ch === '\\') {
      i += 2
    } else if (ch === '[') {
      i += 1
      while (i < source.length && source[i] !== ']') i += source[i] === '\\' ? 2 : 1
      i += 1 // past ']'
    } else {
      if (ch === ')' && ways.length > 1) tokenWays = ways.pop() ?? 1
      i += 1
    }
    const quantifier = readQuantifier(source, i)
    if (quantifier !== undefined) {
      const { min, max, end } = quantifier
      if (tokenWays > 1) {
        tokenWays **= max
        if (max > 1 && tokenWays > MAX_BOUNDED_WAYS) return true
      }
      tokenWays *= Math.max(1, max - min + 1)
      i = end
    }
    ways.push((ways.pop() ?? 1) * tokenWays)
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
  if (hasNestedQuantifier(source)) {
    return 'pattern nests a quantifier inside a repeated group (e.g. "(a+)+" or "(a?a?)+"), which can backtrack catastrophically; rewrite it without nested quantifiers'
  }
  return null
}
