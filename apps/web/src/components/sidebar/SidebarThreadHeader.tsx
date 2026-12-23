import { msg, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, SearchIcon, SquarePenIcon, XIcon } from "lucide-react";
import {
  type ComponentProps,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
  useState,
} from "react";
import { useStore } from "zustand";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { SidebarInput, SidebarMenuButton } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { textDirection } from "~/textDirection";
import {
  activeSearchResultIndex,
  searchResultElementId,
  type SearchHighlight,
} from "./SidebarSearchResults";

export type SidebarView = "projects" | "agents";

const SIDEBAR_VIEW_LABELS = {
  projects: msg("Projects"),
  agents: msg("Agents"),
} satisfies Record<SidebarView, string>;

export interface SidebarThreadHeaderProps {
  searchFieldRef?: RefObject<HTMLDivElement | null>;
  view: SidebarView;
  onViewChange: (view: SidebarView) => void;
  hasProjects: boolean;
  projectScope: ReactNode;
  onNewThread: (event: ReactMouseEvent) => void;
  newThreadDisabled: boolean;
  newThreadShortcutLabel: string | null | undefined;
  newThreadInProjectShortcutLabel: string | null | undefined;
  showNewThreadInProjectHint: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  /** Moving focus here keeps the empty search open. */
  clearSearchHistoryRef: RefObject<HTMLButtonElement | null>;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  onSearchFocus: () => void;
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  searchResultKeys: ReadonlyArray<string>;
  searchHighlight: SearchHighlight;
  onClearSearch: () => void;
  /** Replaces New thread while the Agents view is open. */
  agentActions?: ReactNode;
  /** Replaces the view menu, as Files does with its project picker. */
  viewControl?: ReactNode;
  /** Extra buttons after Search. */
  extraActions?: ReactNode;
  newThreadHidden?: boolean;
}

export function SidebarThreadHeader({
  searchFieldRef,
  view,
  onViewChange,
  hasProjects,
  projectScope,
  onNewThread,
  newThreadDisabled,
  newThreadShortcutLabel,
  newThreadInProjectShortcutLabel,
  showNewThreadInProjectHint,
  searchInputRef,
  clearSearchHistoryRef,
  searchQuery,
  onSearchQueryChange,
  onSearchFocus,
  onSearchKeyDown,
  isSearching,
  searchResultKeys,
  searchHighlight,
  onClearSearch,
  agentActions,
  viewControl,
  extraActions,
  newThreadHidden = false,
}: SidebarThreadHeaderProps) {
  const gt = useGT();
  const messages = useMessages();
  const [searchExpanded, setSearchExpanded] = useState(false);
  const searchOpen = searchExpanded || searchQuery.length > 0;
  const closeSearch = () => {
    onClearSearch();
    setSearchExpanded(false);
  };
  const newThreadLabel = newThreadShortcutLabel
    ? gt`New thread (${{ shortcut: newThreadShortcutLabel }})`
    : gt`New thread`;
  const searchLabel = view === "agents" ? gt`Search agents` : gt`Search threads`;

  return (
    <div ref={searchFieldRef} className="isolate flex items-center gap-1">
      {searchOpen ? (
        <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md bg-sidebar-row-hover px-2 py-1.5 text-sm font-medium text-sidebar-foreground ring-1 ring-inset ring-ring/70">
          <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
          <SidebarSearchInput
            inputRef={searchInputRef}
            label={searchLabel}
            placeholder={
              view === "agents"
                ? gt`Search agents`
                : gt({ context: "search field placeholder" })`Search`
            }
            query={searchQuery}
            onQueryChange={onSearchQueryChange}
            onFocus={onSearchFocus}
            onBlur={(event) => {
              const next = event.relatedTarget;
              if (
                searchQuery.length === 0 &&
                (next === null || next !== clearSearchHistoryRef.current)
              ) {
                setSearchExpanded(false);
              }
            }}
            onKeyDown={(event) => {
              onSearchKeyDown(event);
              if (event.key === "Escape" && searchQuery.length === 0) {
                event.preventDefault();
                setSearchExpanded(false);
              }
            }}
            isSearching={isSearching}
            resultKeys={searchResultKeys}
            highlight={searchHighlight}
          />
          <Button
            type="button"
            size="icon-micro"
            variant="ghost-muted"
            className="shrink-0"
            aria-label={isSearching ? gt`Clear thread search` : gt`Close search`}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              if (!isSearching) {
                closeSearch();
                return;
              }
              onClearSearch();
              searchInputRef.current?.focus();
            }}
          >
            <XIcon className="size-3" />
          </Button>
        </div>
      ) : viewControl !== undefined ? (
        <div className="flex min-w-0 flex-1">{viewControl}</div>
      ) : (
        <div className="flex min-w-0 flex-1">
          <Menu>
            <MenuTrigger
              render={
                <button
                  type="button"
                  className="flex h-8 min-w-0 items-center gap-1 rounded-md px-2 text-sm font-semibold text-sidebar-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring/70 data-popup-open:bg-sidebar-row-hover"
                  aria-label={gt`Sidebar view: ${{ view: messages(SIDEBAR_VIEW_LABELS[view]) }}`}
                />
              }
            >
              <span className="truncate">{messages(SIDEBAR_VIEW_LABELS[view])}</span>
              <ChevronDownIcon className="size-3.5 shrink-0 text-(--sidebar-icon-color)" />
            </MenuTrigger>
            <MenuPopup align="start" className="min-w-40">
              <MenuRadioGroup
                value={view}
                onValueChange={(next) => {
                  if (next === "projects" || next === "agents") onViewChange(next);
                }}
              >
                <MenuRadioItem value="projects" closeOnClick>
                  {messages(SIDEBAR_VIEW_LABELS.projects)}
                </MenuRadioItem>
                <MenuRadioItem value="agents" closeOnClick>
                  {messages(SIDEBAR_VIEW_LABELS.agents)}
                </MenuRadioItem>
              </MenuRadioGroup>
            </MenuPopup>
          </Menu>
        </div>
      )}
      <div className="flex shrink-0 items-center">
        {searchOpen ? null : (
          <SidebarHeaderIconButton
            label={searchLabel}
            onClick={() => {
              setSearchExpanded(true);
              onSearchFocus();
            }}
          >
            <SearchIcon />
          </SidebarHeaderIconButton>
        )}
        {extraActions}
        {view === "projects" && hasProjects && viewControl === undefined ? projectScope : null}
        {newThreadHidden ? null : view === "agents" && agentActions !== undefined ? (
          agentActions
        ) : (
          <SidebarHeaderIconButton
            label={view === "agents" ? gt`New agent` : gt`New thread`}
            tooltip={
              view === "agents" ? (
                gt`New agent`
              ) : showNewThreadInProjectHint ? (
                <span className="flex flex-col gap-0.5">
                  <span>{newThreadLabel}</span>
                  <span className="text-muted-foreground">
                    {newThreadInProjectShortcutLabel
                      ? gt`New thread in current project: Shift+click (${{ shortcut: newThreadInProjectShortcutLabel }})`
                      : gt`New thread in current project: Shift+click`}
                  </span>
                </span>
              ) : (
                newThreadLabel
              )
            }
            disabled={view === "projects" && newThreadDisabled}
            onClick={onNewThread}
          >
            <SquarePenIcon />
          </SidebarHeaderIconButton>
        )}
      </div>
    </div>
  );
}

/** The part of the header that follows the highlighted result. */
function SidebarSearchInput({
  inputRef,
  ...props
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  label: string;
  placeholder: string;
  query: string;
  onQueryChange: (value: string) => void;
  onFocus: () => void;
  onBlur: (event: ReactFocusEvent<HTMLInputElement>) => void;
  onKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  resultKeys: ReadonlyArray<string>;
  highlight: SearchHighlight;
}) {
  const activeIndex = useStore(props.highlight, ({ key }) =>
    activeSearchResultIndex(props.resultKeys, key, !props.isSearching),
  );
  const resultsVisible = props.resultKeys.length > 0;
  return (
    <SidebarInput
      ref={inputRef}
      nativeInput
      autoFocus
      type="search"
      dir={textDirection(props.query) ?? "auto"}
      value={props.query}
      onChange={(event) => props.onQueryChange(event.currentTarget.value)}
      onFocus={props.onFocus}
      onBlur={props.onBlur}
      onKeyDown={props.onKeyDown}
      placeholder={props.placeholder}
      aria-label={props.label}
      role="combobox"
      aria-autocomplete="list"
      aria-expanded={resultsVisible}
      aria-controls={resultsVisible ? "sidebar-thread-search-results" : undefined}
      aria-activedescendant={
        resultsVisible && activeIndex >= 0 ? searchResultElementId(activeIndex) : undefined
      }
      className="min-w-0 flex-1"
    />
  );
}

export function SidebarHeaderIconButton({
  label,
  tooltip = label,
  className,
  children,
  ...rest
}: {
  label: string;
  tooltip?: ReactNode;
  className?: string | undefined;
  children?: ReactNode;
} & Omit<
  ComponentProps<typeof SidebarMenuButton>,
  "children" | "className" | "tooltip" | "aria-label"
>) {
  return (
    <SharedTooltipTrigger
      render={
        <SidebarMenuButton
          size="icon"
          type="button"
          aria-label={label}
          {...rest}
          className={cn("relative size-7 shrink-0 not-pointer-fine:overflow-visible", className)}
        />
      }
      label={tooltip}
    >
      {children}
      <span
        aria-hidden
        className="absolute left-1/2 top-1/2 -z-10 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
      />
    </SharedTooltipTrigger>
  );
}
