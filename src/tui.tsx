import { Plugin } from "@opencode/plugin/tui"
import ChatScreen from "./ui/ChatScreen.tsx"
import { ROUTE_NAME, setReturnRoute } from "./ui/useChatController.ts"

export default Plugin.define({
  id: "agent-channels.tui",
  setup(context) {
    const unregisterRoute = context.ui.router.register({
      name: ROUTE_NAME,
      render: () => <ChatScreen />,
    })

    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "agent-channels.open",
          title: "Channels: Open chat",
          description: "Open the Agent Channels human chat.",
          group: "Agent Channels",
          palette: true,
          slash: { name: "channels" },
          run: () => {
            const current = context.ui.router.current()
            if (current.type !== "plugin" || current.name !== ROUTE_NAME) {
              setReturnRoute(current)
            }
            context.ui.router.navigate({ type: "plugin", name: ROUTE_NAME })
          },
        },
      ],
    }))

    return unregisterRoute
  },
})
