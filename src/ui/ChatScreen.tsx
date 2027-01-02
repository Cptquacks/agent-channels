import { Show } from "solid-js"
import { useChatController } from "./useChatController.ts"
import ChannelSidebar from "./components/ChannelSidebar.tsx"
import ChatHeader from "./components/ChatHeader.tsx"
import MessageList from "./components/MessageList.tsx"
import Composer from "./components/Composer.tsx"
import NoChannelSelected from "./components/NoChannelSelected.tsx"

export default function ChatScreen() {
  const controller = useChatController()
  const theme = controller.theme

  return (
    <box
      width="100%"
      height="100%"
      flexDirection="column"
      backgroundColor={theme.background.base}
      onKeyDown={controller.handleScreenKey}
    >
      <box flexGrow={1} flexDirection="row" minHeight={0}>
        <ChannelSidebar
          channels={controller.channels()}
          selectedID={controller.selectedID()}
          theme={theme}
          onSelect={(channel) => void controller.openChannel(channel)}
        />

        <box flexGrow={1} flexDirection="column" paddingLeft={0} minWidth={0} minHeight={0}>
          <Show
            when={controller.selectedChannel()}
            fallback={
              <NoChannelSelected
                dialogOpen={controller.dialogOpen()}
                theme={theme}
                onKeyDown={controller.handleScreenKey}
              />
            }
          >
            {(channelAccessor) => {
              return (
                <>
                  <ChatHeader channel={channelAccessor()} theme={theme} />
                  <MessageList messages={controller.messages()} channel={channelAccessor()} theme={theme} />
                  <Composer
                    theme={theme}
                    channelName={channelAccessor().name}
                    draft={controller.draft()}
                    sending={controller.sending()}
                    dialogOpen={controller.dialogOpen()}
                    status={controller.status()}
                    connection={controller.connection()}
                    footer={controller.footer()}
                    setInput={controller.setInput}
                    onContentChange={controller.handleComposerChange}
                    onSubmit={(value) => void controller.sendMessage(value)}
                    onKeyDown={controller.handleComposerKey}
                  />
                </>
              )
            }}
          </Show>
        </box>
      </box>
    </box>
  )
}
