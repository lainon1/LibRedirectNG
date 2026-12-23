<script lang="ts">
  import {
    getPingCacheGeneration,
    getSettingsGeneration,
    pingCacheCleared,
    readPingCache,
    savePingResults,
  } from "../../../assets/javascripts/settings.ts"
  import { probeInstance } from "../../instance-probe.ts"
  import type { Settings, ServiceDefinition, PingCache, PingResult } from "../../../assets/javascripts/types.ts"
  import { configuredInstances, priorityInstance } from "../../../assets/javascripts/types.ts"
  const browser = globalThis.chrome

  import Button from "../../components/Button.svelte"
  import AddIcon from "../../icons/AddIcon.svelte"
  import { options } from "../stores"
  import PingIcon from "../../icons/PingIcon.svelte"
  import AutoPickIcon from "../../icons/AutoPickIcon.svelte"
  import Row from "../../components/Row.svelte"
  import Input from "../../components/Input.svelte"
  import CloseIcon from "../../icons/CloseIcon.svelte"
  import SettingsSection from "../SettingsSection.svelte"
  import { getAbortSignal, onMount } from "svelte"
  import { MediaQuery, SvelteSet } from "svelte/reactivity"
  import utils, {
    bundledConfig,
    instanceInputUrl,
    instanceUrl,
    type InstanceDirectory,
    type InstancePickError,
  } from "../../../assets/javascripts/utils.ts"

  let {
    serviceConf,
    selectedFrontend,
    settings,
  }: {
    serviceConf: ServiceDefinition
    selectedFrontend: string
    settings: Settings
  } = $props()

  let directory = $state.raw<InstanceDirectory>()
  let redirects = $derived(directory?.list)
  let selectedInstances = $derived([...new Set(configuredInstances(settings, selectedFrontend) ?? [])])
  let preferred = $derived(priorityInstance(settings, selectedFrontend, selectedInstances))
  let selectedSet = $derived(new Set(selectedInstances))
  let publicInstanceSet = $derived.by(() => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- Rebuilt when the public lists change.
    const instances = new Set<string>()
    for (const group of Object.values(redirects?.[selectedFrontend] ?? {})) {
      for (const url of group) instances.add(url)
    }
    return instances
  })
  let cloudflareInstances = $derived(new Set(directory?.blacklist?.cloudflare))
  let anubisInstances = $derived(new Set(directory?.blacklist?.anubis))
  let goAwayInstances = $derived(new Set(directory?.blacklist?.["go-away"]))
  let allInstances = $derived([...new Set([...selectedInstances, ...(redirects?.[selectedFrontend]?.clearnet ?? [])])])
  let pingCache = $state<PingCache>({})
  let pingController = new AbortController()
  class FrontendView {
    pendingPings = $state.raw(new SvelteSet<string>())
    pinging = $state(false)
    autoPicking = $state(false)
    failure = $state<InstancePickError>()
    addInstanceValue = $state("")
    invalidInstance = $state(false)

    readonly frontend: string
    readonly signal: AbortSignal

    constructor(frontend: string, signal: AbortSignal) {
      this.frontend = frontend
      this.signal = signal
    }
  }
  const frontendWork = $derived(new FrontendView(selectedFrontend, getAbortSignal()))
  const loadingMessage = browser.i18n.getMessage("loading")
  const wide = new MediaQuery("(min-width: 48rem)")

  let publicNetworks = $derived(
    Object.entries(bundledConfig.networks).flatMap(([id, network]) => {
      const urls = redirects?.[selectedFrontend]?.[id]
      return urls?.length ? [{ id, name: network.name, urls }] : []
    })
  )

  function describeProbe(result: Awaited<ReturnType<typeof utils.ping>>): PingResult {
    switch (result.kind) {
      case "ok": {
        const { time } = result
        const color = time <= 1000 ? "var(--success)" : time <= 2000 ? "var(--active)" : undefined
        return { color, value: `${time}ms`, challenge: result.protection }
      }
      case "challenge":
        return { challenge: result.provider }
      case "http-error":
        return { color: "var(--danger)", value: `HTTP ${result.status}` }
      case "redirect":
        return { color: "var(--danger)", value: browser.i18n.getMessage("instanceRedirectUnavailable") }
      case "unreachable":
        return { color: "var(--danger)", value: browser.i18n.getMessage("instanceUnreachable") }
    }
  }

  const directoryController = new AbortController()
  let loadingInstances = $state(false)
  let instanceError = $state(false)
  let instanceSource = $derived(settings.fetchInstances)
  let loaded = false

  onMount(() => {
    const onStorageChanged: Parameters<typeof browser.storage.onChanged.addListener>[0] = (changes, area) => {
      if (area !== "local" || !pingCacheCleared(changes)) return
      pingController.abort()
      pingController = new AbortController()
      pingCache = {}
      frontendWork.pendingPings = new SvelteSet()
      frontendWork.pinging = false
    }
    browser.storage.onChanged.addListener(onStorageChanged)
    return () => {
      browser.storage.onChanged.removeListener(onStorageChanged)
      pingController.abort()
      directoryController.abort()
    }
  })

  function loadInstancePanel() {
    if (loaded) return
    loaded = true
    const { signal } = pingController
    void readPingCache()
      .then(cachedPings => {
        if (signal.aborted) return
        for (const [instance, result] of Object.entries(cachedPings)) pingCache[instance] ??= result
      })
      .catch(console.error)
    void loadPublicInstances()
  }

  async function loadPublicInstances(refresh = false) {
    const source = instanceSource
    const { signal } = directoryController
    loadingInstances = source !== "disable"
    instanceError = false
    if (source === "disable") return

    const result = await utils.getInstanceDirectory(source, { signal, refresh })
    if (signal.aborted) return
    if (result) directory = result
    instanceError = !result
    loadingInstances = false
  }

  async function addInstance() {
    const view = frontendWork
    const input = view.addInstanceValue
    const url = instanceInputUrl(input)
    view.invalidInstance = !url
    if (!url) return
    const instance = utils.protocolHost(url)
    if ((await options.updateInstances(view.frontend, [instance])) && view.addInstanceValue === input)
      view.addInstanceValue = ""
  }

  function removeInstance(instance: string) {
    void options.updateInstances(selectedFrontend, [], [instance])
  }

  async function autoPick() {
    const work = frontendWork
    if (work.autoPicking) return
    const { frontend, signal } = work
    work.autoPicking = true
    work.failure = undefined
    const source = instanceSource
    try {
      const generation = await getSettingsGeneration()
      if (signal.aborted) return
      const picked = await utils.pickPublicInstance(source, frontend, {
        excluded: selectedInstances,
        signal,
        probe: probeInstance,
      })
      if (signal.aborted) return
      if ("error" in picked) {
        work.failure = picked.error
      } else {
        await options.updateInstances(frontend, [picked.instance], [], { generation, source })
      }
    } catch (problem) {
      console.error(problem)
      if (!signal.aborted) work.failure = "autoPickFailed"
    } finally {
      work.autoPicking = false
    }
  }

  async function pingInstances() {
    const work = frontendWork
    if (work.pinging) return
    const instances = allInstances
    if (!instances.length) return
    work.pinging = true
    const signal = AbortSignal.any([work.signal, pingController.signal])
    const pending = work.pendingPings
    let next = 0
    async function pingBatch() {
      while (!signal.aborted && next < instances.length) {
        const instance = instances[next++]
        pending.add(instance)
        try {
          const result = await probeInstance(instance, signal)
          if (!signal.aborted) pingCache[instance] = describeProbe(result)
        } finally {
          pending.delete(instance)
        }
      }
    }
    try {
      const generation = await getPingCacheGeneration()
      await Promise.all(Array.from({ length: Math.min(8, instances.length) }, pingBatch))
      if (!signal.aborted) {
        const measured = Object.fromEntries(instances.map(instance => [instance, $state.snapshot(pingCache[instance])]))
        await savePingResults(generation, measured)
      }
    } catch (problem) {
      console.error(problem)
    } finally {
      if (!signal.aborted) work.pinging = false
    }
  }
</script>

{#if serviceConf.frontends[frontendWork.frontend]?.instanceList}
  <SettingsSection title={browser.i18n.getMessage("serviceInstances")}>
    <div class="instance-actions" {@attach loadInstancePanel}>
      <Button onclick={pingInstances} disabled={frontendWork.pinging || allInstances.length === 0}>
        <PingIcon class="margin margin_{document.body.dir}" />
        {browser.i18n.getMessage("pingInstances") || "Ping Instances"}
      </Button>
      <Button
        onclick={autoPick}
        disabled={frontendWork.autoPicking || loadingInstances || instanceSource === "disable"}
      >
        <AutoPickIcon class="margin margin_{document.body.dir}" />
        {browser.i18n.getMessage("autoPickInstance") || "Auto Pick Instance"}
      </Button>
    </div>
    {#if frontendWork.failure}
      <p role="status">{browser.i18n.getMessage(frontendWork.failure)}</p>
    {/if}

    <div class="list-heading">
      <h3>{browser.i18n.getMessage("selectedInstances")}</h3>
      <button
        type="button"
        onclick={() => options.updateInstances(selectedFrontend, [], "all")}
        class="add"
        disabled={selectedInstances.length === 0}
        aria-label={browser.i18n.getMessage("clearSelectedInstances")}
        title={browser.i18n.getMessage("clearSelectedInstances")}
      >
        <CloseIcon style="color: var(--active);" />
      </button>
    </div>
    <div>
      <div class="instance-row">
        <Input
          bind:value={frontendWork.addInstanceValue}
          dir="ltr"
          type="text"
          inputmode="url"
          placeholder="https://instance.com"
          aria-label={browser.i18n.getMessage("newInstanceUrl")}
          aria-invalid={frontendWork.invalidInstance}
          aria-describedby={frontendWork.invalidInstance ? "instance-url-error" : undefined}
          oninput={() => (frontendWork.invalidInstance = false)}
          onkeydown={e => e.key === "Enter" && addInstance()}
        />
        <button
          type="button"
          onclick={addInstance}
          class="add"
          aria-label={browser.i18n.getMessage("addInstance")}
          title={browser.i18n.getMessage("addInstance")}
        >
          <AddIcon />
        </button>
      </div>
      {#if frontendWork.invalidInstance}
        <p id="instance-url-error" role="alert">{browser.i18n.getMessage("invalidInstanceUrl")}</p>
      {/if}

      <div class="instance-list">
        {#each selectedInstances as instance (instance)}
          {@render instanceRow(instance, false)}
        {:else}
          <p class="hint">{browser.i18n.getMessage("noSelectedInstances")}</p>
        {/each}
      </div>

      <details class="public-directory" open={wide.current}>
        <summary>{browser.i18n.getMessage("publicInstances")}</summary>
        {#if instanceSource !== "disable"}
          <Button disabled={loadingInstances} onclick={() => loadPublicInstances(true)}>
            {browser.i18n.getMessage("refreshPublicInstances")}
          </Button>
        {/if}
        {#if loadingInstances}
          <p role="status">{browser.i18n.getMessage("loadingPublicInstances")}</p>
        {:else if instanceSource === "disable"}
          <p class="hint">{browser.i18n.getMessage("publicInstancesDisabled")}</p>
        {:else if instanceError}
          <p role="status">
            {browser.i18n.getMessage(directory ? "publicInstancesRefreshFailed" : "publicInstancesUnavailable")}
          </p>
        {/if}
        {#if directory && instanceSource !== "disable"}
          <p class="hint">
            {browser.i18n.getMessage("publicInstancesUpdatedAt", new Date(directory.updatedAt).toLocaleString())}
          </p>
          {#each publicNetworks as network (network.id)}
            <details open={network.id === "clearnet"}>
              <summary>
                <bdi>{network.name} <span class="hint">({network.urls.length})</span></bdi>
              </summary>
              <Row>
                <Button
                  disabled={network.urls.every(instance => selectedSet.has(instance))}
                  onclick={() => options.updateInstances(selectedFrontend, network.urls)}
                  >{browser.i18n.getMessage("addAllInstances")}</Button
                >
              </Row>
              <div class="instance-list">
                {#each network.urls as instance (instance)}
                  {@render instanceRow(instance, true)}
                {/each}
              </div>
            </details>
          {:else}
            <p class="hint">{browser.i18n.getMessage("noPublicInstances")}</p>
          {/each}
        {/if}
      </details>
    </div>
  </SettingsSection>
{/if}

{#snippet instanceRow(instance: string, publicList: boolean)}
  {const address = $derived(instanceUrl(instance))}
  {const selected = $derived(selectedSet.has(instance))}
  {const isPreferred = $derived(preferred === instance)}
  {const action = $derived(browser.i18n.getMessage(selected ? "removeInstance" : "addInstance"))}
  <div class="instance-row">
    <div class="instance-info">
      <div class="instance-heading">
        <a class="instance-address" href={instance} target="_blank" rel="noopener noreferrer">
          <bdi class="instance-host" dir="ltr">{address?.host ?? instance}</bdi>
          {#if address && address.pathname !== "/"}
            <bdi class="instance-path" dir="ltr">{address.pathname}</bdi>
          {/if}
        </a>
        {#if !publicList && isPreferred}
          <span class="priority-label">{browser.i18n.getMessage("priorityInstanceLabel")}</span>
        {/if}
      </div>
      <div class="instance-meta">
        {#if address?.protocol === "http:"}
          <bdi>HTTP</bdi>
        {/if}
        {#if (publicList && cloudflareInstances.has(instance)) || pingCache[instance]?.challenge === "cloudflare"}
          <a
            class="warning"
            href="https://libredirect.manerakai.com/docs.html#instances"
            target="_blank"
            rel="noopener noreferrer"
            >Cloudflare</a
          >
        {/if}
        {#if (publicList && anubisInstances.has(instance)) || pingCache[instance]?.challenge === "anubis"}
          <span class="warning">Anubis</span>
        {/if}
        {#if (publicList && goAwayInstances.has(instance)) || pingCache[instance]?.challenge === "go-away"}
          <span class="warning">go-away</span>
        {/if}
        {#if publicList && selected}
          <span class="hint">{browser.i18n.getMessage("instanceSelected")}</span>
        {:else if !publicList && !publicInstanceSet.has(instance)}
          <span class="hint">{browser.i18n.getMessage("instanceCustom")}</span>
        {/if}
        {#if frontendWork.pendingPings.has(instance)}
          <span class="hint">{loadingMessage}</span>
        {:else if pingCache[instance]?.value}
          <span style:color={pingCache[instance].color}>{pingCache[instance].value}</span>
        {/if}
      </div>
    </div>
    <div class="instance-row-actions">
      {#if !publicList}
        {const label = $derived(browser.i18n.getMessage("useInstanceByDefault", instance))}
        <button
          type="button"
          class="add priority"
          aria-label={label}
          title={label}
          aria-pressed={isPreferred}
          onclick={() => options.save("priorityInstances", isPreferred ? null : instance, selectedFrontend)}
        >
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none">
            <path
              d="m12 3 2.8 5.6 6.2.9-4.5 4.4 1.1 6.1-5.6-2.9-5.6 2.9 1.1-6.1L3 9.5l6.2-.9L12 3Z"
              stroke="currentColor"
              stroke-width="1.7"
              stroke-linejoin="round"
            />
          </svg>
        </button>
      {/if}
      <button
        type="button"
        class="add"
        aria-label={browser.i18n.getMessage(selected ? "removeItem" : "addItem", instance)}
        title={action}
        onclick={() => (selected ? removeInstance(instance) : options.updateInstances(selectedFrontend, [instance]))}
      >
        {#if selected}
          <CloseIcon />
        {:else}
          <AddIcon />
        {/if}
      </button>
    </div>
  </div>
{/snippet}

<style>
  .public-directory {
    margin-block-start: 12px;
    border-block-start: 1px solid var(--border-color);
  }

  .public-directory > summary {
    padding-block: 12px;
    font-weight: 650;
    cursor: pointer;
  }

  .instance-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 8px;
    margin-block: 6px;
  }

  .instance-row :global(input) {
    inline-size: 100%;
    max-inline-size: 400px;
  }

  .instance-row-actions {
    display: flex;
    align-items: center;
  }

  .instance-info,
  .instance-address {
    min-inline-size: 0;
  }

  .instance-host,
  .instance-path {
    max-inline-size: 100%;
  }

  .instance-heading,
  .instance-meta {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 3px 8px;
  }

  .instance-address {
    display: flex;
    flex-direction: column;
    align-items: start;
  }

  .instance-host {
    font-weight: 650;
  }

  .instance-path,
  .instance-meta,
  .instance-meta .hint {
    color: var(--muted);
    font-size: 0.825rem;
  }

  .instance-meta {
    margin-block-start: 2px;
    font-variant-numeric: tabular-nums;
  }

  .instance-meta:empty {
    display: none;
  }

  .add.priority {
    display: grid;
    place-items: center;
  }

  .priority-label,
  .priority[aria-pressed="true"] {
    color: var(--active);
  }

  .priority-label {
    padding-inline: 6px;
    border-radius: 5px;
    background: color-mix(in srgb, var(--bg-panel), var(--accent-fill) 18%);
    font-size: 0.775rem;
    font-weight: 600;
  }

  .priority[aria-pressed="true"] svg {
    fill: currentColor;
  }

  .add {
    background-color: transparent;
    border: none;
    color: var(--text);
    padding: 0;
    margin: 0;
    text-decoration: none;
    display: inline-block;
    cursor: pointer;
    min-inline-size: 36px;
    min-block-size: 36px;
    border-radius: 8px;
    flex-shrink: 0;
  }

  a {
    color: var(--text);
    text-decoration: none;
    word-wrap: anywhere;
  }

  a:hover {
    text-decoration: underline;
  }

  .instance-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }

  .instance-actions :global(.margin) {
    margin-inline-end: 8px;
  }

  .list-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-block-start: 12px;
  }

  h3 {
    margin: 0;
    font-size: 0.925rem;
  }

  .instance-list {
    border-block-start: 1px solid var(--border-color);
  }

  .hint {
    color: var(--muted);
    font-size: 0.875rem;
  }

  .warning {
    color: var(--danger);
  }

  .public-directory > details {
    padding-block: 9px;
    border-block-start: 1px solid var(--border-color);
  }

  summary {
    cursor: pointer;
    font-weight: 600;
  }

  .add:hover:enabled {
    background: var(--bg-secondary);
    color: var(--active);
  }

  .add:disabled {
    opacity: 0.45;
    cursor: default;
  }

  @media (pointer: coarse) {
    .add {
      min-inline-size: 44px;
      min-block-size: 44px;
    }
  }
</style>
