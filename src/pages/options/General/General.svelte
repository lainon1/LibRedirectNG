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
        onsave={value => options.save("theme", value)}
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
        onsave={value => options.save("fetchInstances", value)}
      />
    </Row>

    <Row>
      <Checkbox
        label={incognitoLabel}
        checked={settings.redirectOnlyInIncognito}
        onsave={checked => options.save("redirectOnlyInIncognito", checked)}
      />
    </Row>
    <Row>
      <Checkbox
        label={linkMenuLabel}
        checked={settings.linkContextMenu !== false}
        onsave={checked => options.save("linkContextMenu", checked)}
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
