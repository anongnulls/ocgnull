import { useLanguage } from "@/runtime/i18n/language"
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"

export function DialogUsageExceeded(props: {
  reset?: string
  onConnect: () => void
  onSuppress: () => void
}) {
  const dialog = useDialog()
  const language = useLanguage()

  return (
    <Dialog fit>
      <DialogHeader>
        <DialogTitleGroup
          title={language.t("session.freeLimit.title")}
          description={
            props.reset
              ? language.t("session.freeLimit.reset", { time: props.reset })
              : language.t("session.freeLimit.noReset")
          }
        />
      </DialogHeader>
      <DialogBody>
        <div class="flex flex-wrap justify-end gap-2 pl-6 pr-2.5 pb-3">
          <Button
            variant="ghost"
            size="large"
            onClick={() => {
              props.onSuppress()
              dialog.close()
            }}
          >
            {language.t("dialog.usageExceeded.dontShowAgain")}
          </Button>
          <Button
            variant="contrast"
            size="large"
            onClick={() => {
              dialog.close()
              props.onConnect()
            }}
          >
            {language.t("session.freeLimit.connect")}
          </Button>
        </div>
      </DialogBody>
    </Dialog>
  )
}
