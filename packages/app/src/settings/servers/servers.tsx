import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { createMemo, For, Show, type Component } from "solid-js"
import { ServerRowMenu } from "@/servers/registry/row-menu"
import { ServerHealthIndicator } from "@/servers/registry/row"
import { PluginServerRow } from "@/servers/registry/plugin-row"
import { AddServerMenu } from "@/servers/registry/add-menu"
import { useLanguage } from "@/runtime/i18n/language"
import { ServerConnection } from "@/runtime/server/registry"
import { useServerCollectionController } from "@/servers/registry/controller"
import { DialogServer } from "@/servers/connect/dialog"
import { SettingsRow } from "@/settings/row"
import { SettingsList } from "@/settings/list"
import { ShellSetting } from "@/settings/general/general"
import { createServerShellController } from "@/settings/general/controllers"
import type { SettingsServer } from "./inventory"
import { serverPagesConnection, unauthorizedHttpServer } from "./machine"
import "@/settings/settings.css"

/** The only server's connection and preferences. */
export const SettingsServerGeneral: Component<{ entry: SettingsServer; onAddServer: () => void }> = (props) => {
  const language = useLanguage()

  return (
    <>
      <SettingsServersHeader title={language.t("settings.section.server")} onAddServer={props.onAddServer} />

      <div class="settings-tab-body settings-tab-body--sectioned">
        <section class="settings-section settings-server-connection" data-component="settings-server-connection">
          <h3 class="settings-section-title">{language.t("settings.server.section.connection")}</h3>
          <SettingsList>
            <ServerConnectionRow entry={props.entry} />
          </SettingsList>
        </section>

        <ServerPrivacy entry={props.entry} />

        <Show when={serverPagesConnection(props.entry.availability)} keyed>
          {(server) => (
            <section class="settings-section">
              <h3 class="settings-section-title">{language.t("settings.tab.preferences")}</h3>
              <SettingsList>
                <ServerShell server={server} />
              </SettingsList>
            </section>
          )}
        </Show>
      </div>
    </>
  )
}

/** Every server, each with its connection and terminal shell. */
export const SettingsServerList: Component<{
  servers: readonly SettingsServer[]
  /** The server whose shell row search results reveal. */
  selected?: string
  onAddServer: () => void
  onServerChange: (server: ServerConnection.Any) => void
}> = (props) => {
  const language = useLanguage()
  const controller = useServerCollectionController()

  return (
    <>
      <SettingsServersHeader title={language.t("settings.tab.servers")} onAddServer={props.onAddServer} />

      <div class="settings-tab-body settings-tab-body--sectioned">
        <For each={props.servers}>
          {(entry) => (
            <section
              class="settings-section settings-server-connection"
              data-component="settings-server-connection"
              data-server-hidden={controller.connection.isHidden(entry.key) ? "true" : undefined}
              aria-label={entry.name}
            >
              <SettingsList>
                <ServerConnectionRow
                  entry={entry}
                  onServerChange={props.onServerChange}
                  shellMenu
                  action={entry.key === props.selected ? undefined : `settings-shell:${entry.key}`}
                />
              </SettingsList>
              <ServerPrivacy entry={entry} />
            </section>
          )}
        </For>
      </div>
    </>
  )
}

function SettingsServersHeader(props: { title: string; onAddServer: () => void }) {
  const language = useLanguage()

  return (
    <div class="settings-tab-header">
      <div class="settings-tab-header-row">
        <div class="flex min-w-0 flex-col gap-1">
          <h2 class="settings-tab-title">{props.title}</h2>
          <span class="text-11-regular text-v2-text-text-muted">{language.t("settings.servers.description")}</span>
        </div>
        <div class="settings-tab-header-actions">
          <AddServerMenu onAddServer={props.onAddServer} />
        </div>
      </div>
    </div>
  )
}

function ServerConnectionRow(props: {
  entry: SettingsServer
  onServerChange?: (server: ServerConnection.Any) => void
  shellMenu?: boolean
  /** Search reveals the row with the default action; the Servers page names the other servers' rows apart. */
  action?: string
}) {
  const dialog = useDialog()
  const language = useLanguage()
  const controller = useServerCollectionController()
  const health = createMemo(() => controller.collection.health()[props.entry.key])
  const hidden = () => controller.connection.isHidden(props.entry.key)

  const edit = (server: ServerConnection.Http) =>
    void dialog.push(() => <DialogServer mode="edit" server={server} onSave={props.onServerChange} />)

  return (
    <Show
      when={props.entry.source?.entry.row ? props.entry.key : undefined}
      keyed
      fallback={
        <Show when={props.entry.connection}>
          {(server) => (
            <div class="settings-servers-row">
              <div class="settings-servers-lead">
                <ServerHealthIndicator health={health()} />
                <div class="settings-servers-copy">
                  <span class="flex min-w-0 items-center gap-1.5">
                    <bdi class="settings-servers-name truncate" dir="auto">
                      {props.entry.name}
                    </bdi>
                    <Show when={hidden()}>
                      <span class="shrink-0 rounded-[3px] border border-v2-border-border-base px-1 py-0.5 text-[9px] leading-none text-v2-text-text-muted">
                        {language.t("settings.servers.hidden")}
                      </span>
                    </Show>
                  </span>
                  <bdi class="settings-servers-meta" dir="ltr">
                    {ServerConnection.http(server())?.url}
                  </bdi>
                </div>
              </div>
              <div class="settings-servers-actions">
                <Show when={unauthorizedHttpServer(props.entry.availability)}>
                  {(http) => (
                    <Button size="small" variant="neutral" onClick={() => edit(http())}>
                      {language.t("server.action.authenticate")}
                    </Button>
                  )}
                </Show>
                <Show
                  when={props.shellMenu && serverPagesConnection(props.entry.availability)}
                  keyed
                  fallback={<ServerRowMenu server={server()} domain={controller} onEdit={edit} />}
                >
                  {(ready) => (
                    <ServerRowMenu
                      server={server()}
                      domain={controller}
                      onEdit={edit}
                      shell={createServerShellController(() => ready)}
                      action={props.action ?? "settings-shell"}
                    />
                  )}
                </Show>
              </div>
            </div>
          )}
        </Show>
      }
    >
      {(key) => <PluginServerRow server={key} controller={controller} />}
    </Show>
  )
}

function ServerPrivacy(props: { entry: SettingsServer }) {
  const language = useLanguage()
  const controller = useServerCollectionController()
  const privacy = () => {
    const health = controller.collection.health()[props.entry.key]
    return health?.type === "healthy" ? health.privacy : undefined
  }
  const state = (enabled: boolean) => language.t(enabled ? "settings.server.privacy.on" : "settings.server.privacy.off")

  return (
    <section class="settings-section" data-component="server-privacy">
      <h3 class="settings-section-title">{language.t("settings.server.privacy")}</h3>
      <Show when={privacy()} fallback={<span role="status">{language.t("settings.server.privacy.unknown")}</span>}>
        {(policy) => (
          <SettingsList>
            <SettingsRow
              title={language.t("settings.server.privacy.network")}
              description={
                <>
                  {language.t("settings.server.privacy.network.help", {
                    strict: "OCGNULL_STRICT_EGRESS=1",
                    hosts: "OCGNULL_ALLOWED_EGRESS_HOSTS",
                  })}{" "}
                  {language.t("settings.server.privacy.count", { count: policy().allowedHostCount })}
                </>
              }
            >
              <span>{state(policy().strictEgress)}</span>
            </SettingsRow>
            <SettingsRow
              title={language.t("settings.server.privacy.credentials")}
              description={language.t("settings.server.privacy.credentials.help", { optIn: "OCGNULL_ALLOW_AMBIENT_AUTH=1" })}
            >
              <span>{state(policy().ambientAuth)}</span>
            </SettingsRow>
          </SettingsList>
        )}
      </Show>
    </section>
  )
}

function ServerShell(props: { server: ServerConnection.Any }) {
  const controller = createServerShellController(() => props.server)

  return <ShellSetting controller={controller} />
}
