import { existsSync, readFileSync } from 'node:fs'
import { extname } from 'node:path'

const NON_SOURCE_FILE_RE = /\.(?:d|test)\.[cm]?[jt]sx?$/
const TEST_EXTENSIONS = ['ts', 'tsx', 'js', 'jsx', 'mts', 'cts', 'mjs', 'cjs']
const MAX_SOURCE_FILE_LINES = 1200

function countFileLines(rawText) {
  if (rawText.length === 0) return 0
  const normalized = rawText.replace(/\r\n/g, '\n')
  const withoutTrailingNewline = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized
  return withoutTrailingNewline.split('\n').length
}

export default {
  meta: { name: 'foundation' },
  rules: {
    'sibling-test': {
      create(context) {
        return {
          Program(node) {
            const file = context.filename
            if (NON_SOURCE_FILE_RE.test(file)) return
            const base = file.slice(0, -extname(file).length)
            if (!TEST_EXTENSIONS.some((ext) => existsSync(`${base}.test.${ext}`))) {
              context.report({ node, message: 'Add a sibling <source>.test file.' })
            }
          },
        }
      },
    },
    'max-file-lines': {
      create(context) {
        return {
          Program(node) {
            const file = context.filename
            if (NON_SOURCE_FILE_RE.test(file)) return
            const sourceText =
              typeof context.sourceCode?.text === 'string'
                ? context.sourceCode.text
                : readFileSync(file, 'utf8')
            const lineCount = countFileLines(sourceText)
            if (lineCount > MAX_SOURCE_FILE_LINES) {
              context.report({
                node,
                message: `Source file has ${String(lineCount)} lines, exceeding the ${String(MAX_SOURCE_FILE_LINES)}-line maximum. Split along domain boundaries.`,
              })
            }
          },
        }
      },
    },
  },
}
