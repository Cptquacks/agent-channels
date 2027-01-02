import type { KeyEvent, TextareaRenderable } from "@opentui/core"
import { MAX_COMPOSER_LINES, type ConnectionState, type TuiTheme } from "../format.ts"
import { StatusBar } from "./StatusBar.tsx"

export interface ComposerProps {
  theme: TuiTheme
  channelName: string
  draft: string
  sending: boolean
  dialogOpen: boolean
  status: string
  connection: ConnectionState
  footer: string
  setInput: (el: TextareaRenderable | undefined) => void
  onContentChange: () => void
  onSubmit: (value: string) => void
  onKeyDown: (event: KeyEvent) => void
}

export function Composer(props: ComposerProps) {
  let localInput: TextareaRenderable | undefined

  return (
    <box
      flexDirection="column"
      flexShrink={0}
      border={["top"]}
      maxWidth="100%"
      borderColor={props.theme.border.base}
      paddingX={1}
      overflow="scroll"
    >
      <textarea
        ref={(element) => {
          localInput = element
          props.setInput(element)
        }}
        width="100%"
        maxWidth="100%"
        padding={1}
        height="auto"
        minHeight={1}
        maxHeight={MAX_COMPOSER_LINES}
        keyBindings={[
          { name: "return", action: "submit" },
          { name: "kpenter", action: "submit" },
          { name: "linefeed", action: "submit" },
          { name: "return", shift: true, action: "newline" },
          { name: "kpenter", shift: true, action: "newline" },
          { name: "linefeed", shift: true, action: "newline" },
        ]}
        onContentChange={() => props.onContentChange()}
        onSubmit={() => props.onSubmit(localInput?.plainText ?? props.draft)}
        onKeyDown={props.onKeyDown}
        focused={!props.dialogOpen}
        placeholder={props.sending ? "Sending…" : `Write in ${props.channelName}… (shift+enter newline)`}
        textColor={props.theme.text.base}
        backgroundColor={props.theme.background.raised.base}
        focusedBackgroundColor={props.theme.background.raised.high}
        cursorColor={props.theme.text.base}
        wrapMode="word"
      />
      <StatusBar
        theme={props.theme}
        status={props.status}
        connection={props.connection}
        footer={props.footer}
      />
    </box>
  )
}

export default Composer
