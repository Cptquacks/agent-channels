import { For, Show } from "solid-js"
import type { ChannelSummary } from "../../shared/types.ts"
import { APP_VERSION } from "../../shared/version.ts"
import { truncate, type TuiTheme } from "../format.ts"

export interface ChannelSidebarProps {
  channels: ChannelSummary[]
  selectedID: string | undefined
  theme: TuiTheme
  onSelect: (channel: ChannelSummary) => void
}

export default function ChannelSidebar(props: ChannelSidebarProps) {
  return (
    <box
      width={32}
      flexShrink={0}
      flexDirection="column"
      borderStyle="rounded"
      borderColor={props.theme.border.base}
      backgroundColor={props.theme.background.raised.base}
      padding={0}
      minHeight={0}
    >
      <box flexDirection="row" justifyContent="space-between" marginBottom={1}>
        <text fg={props.theme.text.base}>Channels</text>
        <text fg={props.theme.text.faint}>{props.channels.length}</text>
      </box>
      <scrollbox flexGrow={1} width="100%" minHeight={0} scrollY stickyScroll stickyStart="top">
        <For each={props.channels}>
          {(channel) => {
            const selected = () => channel.id === props.selectedID
            return (
              <box
                flexDirection="column"
                paddingX={1}
                paddingY={0}
                marginBottom={1}
                backgroundColor={selected() ? props.theme.background.raised.high : undefined}
                onMouseDown={() => props.onSelect(channel)}
              >
                <text
                  fg={selected() ? props.theme.text.base : props.theme.text.muted}
                  wrapMode="none"
                  truncate
                >
                  {selected() ? "▸ " : "  "}
                  {truncate(channel.name, 21)}
                </text>
                <box flexDirection="row" justifyContent="space-between">
                  <text fg={props.theme.text.faint}>
                    {channel.members.length} member{channel.members.length === 1 ? "" : "s"}
                  </text>
                  <Show when={channel.unread > 0}>
                    <text fg="#f7768e">{channel.unread} new</text>
                  </Show>
                </box>
              </box>
            )
          }}
        </For>
      </scrollbox>
      <box flexDirection="row" marginTop={1} justifyContent="space-between">
        <text fg={props.theme.text.faint}>agent-channels</text>
        <text>{APP_VERSION}</text>
      </box>
    </box>
  )
}
