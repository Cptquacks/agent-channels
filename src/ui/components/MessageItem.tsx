import { For, Show, createMemo } from "solid-js"
import type { ChannelSummary, Message } from "../../shared/types.ts"
import { authorColor, clock, readReceipt, truncate, type TuiTheme } from "../format.ts"

export interface MessageItemProps {
  message: Message
  channel: ChannelSummary
  replyTarget?: Message
  theme: TuiTheme
}

export default function MessageItem(props: MessageItemProps) {
  const own = () => props.message.from.kind === "human"
  const system = () => props.message.from.kind === "system"
  const meta = createMemo(() => {
    const receipt = readReceipt(props.message, props.channel)
    const parts: string[] = []
    if (props.message.kind !== "system") parts.push(props.message.kind)
    if (receipt.total > 0) parts.push(`${receipt.read}/${receipt.total} read`)
    return parts.length > 0 ? `· ${parts.join(" · ")}` : ""
  })

  return (
    <box flexDirection="column" marginBottom={1}>
      <box flexDirection="row" gap={1}>
        <text fg={props.theme.text.faint} wrapMode="none" truncate>
          {clock(props.message.createdAt)}
        </text>
        <text
          fg={system() ? props.theme.text.faint : own() ? "#7dcfff" : authorColor(props.message.from.name)}
          wrapMode="none"
          truncate
        >
          {props.message.from.name}
        </text>
        <text fg={props.theme.text.faint} wrapMode="none" truncate>
          {meta()}
        </text>
      </box>
      <Show when={props.replyTarget}>
        {(target) => (
          <text fg={props.theme.text.faint} wrapMode="none" truncate>
            ↳ replying to {target().from.name}: {truncate(target().text.replace(/\s+/g, " "), 70)}
          </text>
        )}
      </Show>
      <For each={props.message.text.split(/\r?\n/)}>
        {(line) => (
          <text fg={system() ? props.theme.text.faint : props.theme.text.base} wrapMode="word">
            {line || " "}
          </text>
        )}
      </For>
    </box>
  )
}
