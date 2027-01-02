import type { KeyEvent } from "@opentui/core"
import type { TuiTheme } from "../format.ts"

export interface NoChannelSelectedProps {
  dialogOpen: boolean
  theme: TuiTheme
  onKeyDown: (event: KeyEvent) => void
}

export default function NoChannelSelected(props: NoChannelSelectedProps) {
  return (
    <box
      flexGrow={1}
      alignItems="center"
      justifyContent="center"
      flexDirection="column"
      focusable
      focused={!props.dialogOpen}
      onKeyDown={props.onKeyDown}
    >
      <text fg={props.theme.text.muted}>No channel selected</text>
      <text fg={props.theme.text.faint}>Press ctrl+n to create the first channel.</text>
      <text fg={props.theme.text.faint}>Press esc to go back.</text>
    </box>
  )
}
