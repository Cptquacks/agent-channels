import type { ChannelSummary } from "../../shared/types.ts"
import type { TuiTheme } from "../format.ts"

export interface ChatHeaderProps {
  channel: ChannelSummary
  theme: TuiTheme
}

export default function ChatHeader(props: ChatHeaderProps) {
  return (
    <box
      flexDirection="row"
      border={["bottom"]}
      borderColor={props.theme.border.base}
      padding={1}
      paddingY={0.5}
    >
      <box flexDirection="row" justifyContent="center">
        <text fg={props.theme.text.base} wrapMode="none" truncate>
          {props.channel.name} <br />
        </text>
        <text fg={props.theme.text.faint}>
          #{props.channel.id} <br />
        </text>
      </box>
      <box>
        <text
          fg={props.channel.members.length === 0 ? props.theme.text.base : props.theme.text.faint}
          wrapMode="none"
        >
          {props.channel.members.length === 0
            ? "ctrl+a to add your first agents"
            : `members: ${props.channel.members.length}`}
        </text>
      </box>
    </box>
  )
}
