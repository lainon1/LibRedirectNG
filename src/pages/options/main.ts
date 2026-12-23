import App from "./App.svelte"
import { mount } from "svelte"
import { localizePage } from "../i18n"

localizePage(`${chrome.i18n.getMessage("extensionName")} – ${chrome.i18n.getMessage("settings")}`)

const app = mount(App, { target: document.body })

export default app
