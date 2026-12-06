import { readFile } from 'node:fs/promises'

/** Observe real managed store dispatch; the UI preparing phase alone is not this evidence. */
export async function hasManagedPreparation(logPath: string): Promise<boolean> {
  let text: string
  try {
    text = await readFile(logPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  const records: unknown[] = text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
  return records.some(
    (record) =>
      record !== null &&
      typeof record === 'object' &&
      !Array.isArray(record) &&
      'command' in record &&
      record.command === 'store'
  )
}
