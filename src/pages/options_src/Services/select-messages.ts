export const selectMessages = {
  ariaValues: (value: unknown) => chrome.i18n.getMessage("selectOptionSelected", String(value)),
  ariaListOpen: (label: unknown, count: number) =>
    chrome.i18n.getMessage("selectResults", [String(label), count.toLocaleString(chrome.i18n.getUILanguage())]),
  ariaFocused: () => chrome.i18n.getMessage("selectFocused"),
}
