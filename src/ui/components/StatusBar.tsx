import { connectionColor, type ConnectionState, type TuiTheme } from "../format.ts"

export interface StatusBarProps {
  theme: TuiTheme
  status: string
  connection: ConnectionState
  footer: string
}

export function StatusBar(props: StatusBarProps) {
  return (
    <box flexDirection="row" justifyContent="space-between">
      <text fg={props.status ? "#f7768e" : props.theme.text.faint} wrapMode="none" truncate>
        {props.status || props.footer}
      </text>
      <box flexDirection="row">
        <text fg={connectionColor(props.connection)}>●</text>
        <text fg={props.theme.text.faint}>
          {" "}
          {props.connection === "connected" ? "live" : props.connection}
        </text>
      </box>
    </box>
  )
}

export default StatusBar
