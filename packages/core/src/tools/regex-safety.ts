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

/** End of the repetition (`*`, `+`, or `{n,m}`) at `index`, or `index` when there is none. */
function repetitionEnd(source: string, index: number): number {
  if (source[index] === '*' || source[index] === '+') return index + 1
  const count = /\{\d+(?:,\d*)?\}/y
  count.lastIndex = index
  return count.test(source) ? count.lastIndex : index
}

/**
 * Whether `source` repeats a group whose body holds a quantifier of varying length (`*`, `+`, `?`,
 * or `{n,m}`; a fixed `{n}` is not one) — the canonical catastrophic-backtracking shape. Walks the
 * pattern once, honouring `\` escapes and `[...]` character classes, and counts a quantifier
 * wherever it appears, so a misread escape can only refuse more. The mark carries into the enclosing
 * group, so `((a+))+` is caught too.
 */
function hasNestedQuantifier(source: string): boolean {
  const varies = [false]
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (ch === '\\') {
      i += 2
    } else if (ch === '[') {
      i += 1
      while (i < source.length && source[i] !== ']') i += source[i] === '\\' ? 2 : 1
      i += 1 // past ']'
    } else if (ch === '(') {
      varies.push(false)
      i += source[i + 1] === '?' ? 2 : 1 // the `?` of `(?:`, `(?=` or `(?<name>` is not a quantifier
    } else if (ch === ')') {
      const body = varies.length > 1 && varies.pop() === true
      i += 1
      if (body && repetitionEnd(source, i) > i) return true
      if (body) varies[varies.length - 1] = true
    } else {
      const end = repetitionEnd(source, i)
      const fixed = ch === '{' && !source.slice(i, end).includes(',')
      if (ch === '?' || (end > i && !fixed)) varies[varies.length - 1] = true
      i = Math.max(end, i + 1)
    }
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
