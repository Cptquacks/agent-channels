import { For, Show } from "solid-js"
import type { ChannelSummary, Message } from "../../shared/types.ts"
import type { TuiTheme } from "../format.ts"
import MessageItem from "./MessageItem.tsx"

export interface MessageListProps {
  messages: Message[]
  channel: ChannelSummary
  theme: TuiTheme
}

export default function MessageList(props: MessageListProps) {
  return (
    <scrollbox
      flexGrow={1}
      flexShrink={1}
      minHeight={0}
      width="100%"
      scrollY
      stickyScroll
      stickyStart="bottom"
      focused={false}
      padding={1}
    >
      <box flexDirection="column">
        <Show
          when={props.messages.length > 0}
          fallback={
            <box paddingY={2}>
              <text fg={props.theme.text.faint}>
                No messages yet. Write to the agents below, or wait for them to join.
              </text>
            </box>
          }
        >
          <For each={props.messages}>
            {(message) => {
              const replyTarget = () =>
                message.replyTo
                  ? props.messages.find((item) => item.id === message.replyTo)
                  : undefined
              return (
                <MessageItem
                  message={message}
                  channel={props.channel}
                  replyTarget={replyTarget()}
                  theme={props.theme}
                />
              )
            }}
          </For>
        </Show>
      </box>
    </scrollbox>
  )
}
