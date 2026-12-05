import { msg, useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuPopup, MenuTrigger } from "../ui/menu";

export const SIDEBAR_SECTION_LABELS = {
  working: msg("Working", { $context: "sidebar section" }),
  saved: msg("Saved", { $context: "sidebar section for pinned threads" }),
  settled: msg("Settled", { $context: "sidebar section" }),
  archived: msg("Archived", { $context: "sidebar section" }),
};
const SECTION_ORDER = ["working", "saved", "settled", "archived"] as const;
export type SidebarSectionVisibility = Record<keyof typeof SIDEBAR_SECTION_LABELS, boolean>;

export function SidebarSectionFilter({
  sections,
  onChange,
}: {
  sections: SidebarSectionVisibility;
  onChange: (section: keyof SidebarSectionVisibility, visible: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  return (
    <div className="shrink-0 border-t border-border/70 p-1">
      <Menu modal={false}>
        <MenuTrigger
          render={<Button type="button" variant="ghost" size="compact" className="w-full" />}
        >
          <span className="flex-1 text-start">{gt("Show sections")}</span>
          <ChevronRightIcon aria-hidden className="rtl:rotate-180" />
        </MenuTrigger>
        <MenuPopup
          align="start"
          side="inline-end"
          collisionAvoidance={{ side: "flip", align: "shift", fallbackAxisSide: "end" }}
          data-sidebar-section-filter
        >
          {SECTION_ORDER.map((section) => (
            <MenuCheckboxItem
              key={section}
              checked={sections[section]}
              onCheckedChange={(checked) => onChange(section, checked)}
            >
              {messages(SIDEBAR_SECTION_LABELS[section])}
            </MenuCheckboxItem>
          ))}
        </MenuPopup>
      </Menu>
    </div>
  );
}
