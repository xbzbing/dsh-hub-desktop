import { createTranslator, type Translator } from '@shared/i18n'
import type { Language } from '@shared/settings'

let readLanguage: () => Language = () => 'zh'

/** 主进程提示按当前偏好取语言；不缓存翻译器，以便设置变更立即生效。 */
export function configurePluginMessages(reader: () => Language): void {
  readLanguage = reader
}

export const pluginMessage: Translator = (key, params) =>
  createTranslator(readLanguage())(key, params)
