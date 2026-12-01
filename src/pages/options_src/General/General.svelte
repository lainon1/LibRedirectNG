<script lang="ts">
  import type { Settings } from "../../../assets/javascripts/types.ts"
  import Exceptions from "./Exceptions.svelte"
  import SettingsButtons from "./SettingsButtons.svelte"
  import { options } from "../stores"
  import Row from "../../components/Row.svelte"
  import Label from "../../components/Label.svelte"
  import Select from "../../components/Select.svelte"
  import Checkbox from "../../components/Checkbox.svelte"
  import SettingsSection from "../SettingsSection.svelte"

  let { settings }: { settings: Settings } = $props()
  const browser = globalThis.chrome
  const themeLabel = browser.i18n.getMessage("theme") || "Theme"
  const instanceSourceLabel = browser.i18n.getMessage("fetchPublicInstances") || "Fetch public instances"
  const incognitoLabel = browser.i18n.getMessage("redirectOnlyInIncognito") || "Redirect Only in Incognito"
  const linkMenuLabel = browser.i18n.getMessage("linkContextMenu")
</script>

<div class="sections">
  <SettingsSection title={browser.i18n.getMessage("settingsAppearance")}>
    <Row>
      <Label>{themeLabel}</Label>
      <Select
        aria-label={themeLabel}
        values={[
          { value: "detect", name: browser.i18n.getMessage("auto") || "Auto" },
          { value: "light", name: browser.i18n.getMessage("light") || "Light" },
          { value: "dark", name: browser.i18n.getMessage("dark") || "Dark" },
        ]}
        value={settings.theme}
        onchange={e => {
          void options.save("theme", e.currentTarget.value)
        }}
      />
    </Row>
  </SettingsSection>

  <SettingsSection title={browser.i18n.getMessage("settingsRedirectBehavior")}>
    <Row>
      <Label>{instanceSourceLabel}</Label>
      <Select
        aria-label={instanceSourceLabel}
        value={settings.fetchInstances}
        values={[
          { value: "github", name: "GitHub" },
          { value: "codeberg", name: "Codeberg" },
          { value: "disable", name: browser.i18n.getMessage("disable") || "Disable" },
        ]}
        onchange={e => {
          void options.save("fetchInstances", e.currentTarget.value)
        }}
      />
    </Row>

    <Row>
      <Label>{incognitoLabel}</Label>
      <Checkbox
        aria-label={incognitoLabel}
        checked={settings.redirectOnlyInIncognito}
        onchange={e => {
          void options.save("redirectOnlyInIncognito", e.currentTarget.checked)
        }}
      />
    </Row>
    <Row>
      <Label>{linkMenuLabel}</Label>
      <Checkbox
        aria-label={linkMenuLabel}
        checked={settings.linkContextMenu !== false}
        onchange={event => {
          void options.save("linkContextMenu", event.currentTarget.checked)
        }}
      />
    </Row>
  </SettingsSection>

  <SettingsSection title={browser.i18n.getMessage("excludeFromRedirecting") || "Excluded from redirecting"}>
    <Exceptions {settings} />
  </SettingsSection>

  <SettingsSection title={browser.i18n.getMessage("settingsBackup")}>
    <SettingsButtons {settings} />
  </SettingsSection>
</div>

<style>
  .sections {
    display: grid;
    gap: 12px;
  }
</style>
