import type { AssetResource, EnvironmentId, ScopedThreadRef } from "@xcode/contracts";
import {
  HTML_RENDER_COLUMN_WIDTH,
  HTML_RENDER_FULLSCREEN_PARAM,
  htmlRenderFileName,
  htmlRenderFitHeight,
  type HtmlRenderReference,
  clampHtmlRenderFitHeight,
  HTML_RENDER_MAX_FIT_HEIGHT,
  HTML_RENDER_SELECTION_PARAM,
} from "@xcode/shared/htmlRender";
import { T, useGT, Var } from "gt-react";
import { Maximize2Icon } from "lucide-react";
import { type ComponentProps, useEffect, useState } from "react";
import { useAssetGrantRefresh } from "~/assets/assetUrls";
import { useLongLivedAssetUrl } from "~/assets/longLivedAssetUrls";
import { hostedAdmissionRequired } from "~/connection/hostedRelayAdmission";
import {
  prepareVerifiedPreviewSource,
  verifyPreviewIssuer,
} from "~/browser/readVerifiedPreviewAsset";
import { useOpenAssetUrlState } from "~/assets/openAssetUrl";
import { HtmlRenderDocument, OfflineHtmlFile } from "../files/BrowserDocumentFrame";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { HtmlRenderDialog, type HtmlRenderSource } from "./HtmlRenderDialog";
import { readRenderHeights, rememberRenderHeight, renderHeightKey } from "./htmlRenderHeights";
import { observeResize } from "~/lib/observeResize";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";

const MIN_URL_LIFE_MS = 5 * 60_000;

function previewSrc(url: string, fullscreen: boolean) {
  // A hosted source is also the URL its original downloads from, so it stays as issued.
  if (hostedAdmissionRequired(url)) return url;
  const src = new URL(url, window.location.href);
  src.searchParams.set(HTML_RENDER_SELECTION_PARAM, "");
  if (fullscreen) src.searchParams.set(HTML_RENDER_FULLSCREEN_PARAM, "");
  return src.href;
}

function fullscreenSource(source: HtmlRenderSource): HtmlRenderSource {
  return "file" in source ? source : { ...source, src: previewSrc(source.src, true) };
}

/** The full-screen page. One that a dropped connection left unfinished loads again afterwards. */
function ExpandedHtmlRender(
  props: Omit<ComponentProps<typeof HtmlRenderDialog>, "environmentId" | "onComplete"> & {
    readonly environmentId: EnvironmentId;
    readonly resource: AssetResource;
  },
) {
  const { environmentId, resource, source, ...dialog } = props;
  const { assetUrl, reconnects } = useOpenAssetUrlState(environmentId, resource);
  const [page, setPage] = useState({ source, reconnects });
  const [completeSource, setCompleteSource] = useState<HtmlRenderSource | null>(null);
  // A learned route's URL must be verified again before it loads, so that page stays as it is.
  if (
    page.reconnects !== reconnects &&
    page.source !== completeSource &&
    "src" in page.source &&
    !page.source.verified &&
    assetUrl._tag === "Success" &&
    !assetUrl.learnedRoute
  ) {
    setPage({ source: fullscreenSource({ src: assetUrl.url }), reconnects });
  }
  return (
    <HtmlRenderDialog
      {...dialog}
      environmentId={environmentId}
      source={page.source}
      onComplete={() => setCompleteSource(page.source)}
    />
  );
}

export function HtmlRenderFrame(props: {
  readonly onAskInSideChat?: ((text: string) => boolean) | undefined;
  readonly onCite?:
    | ((text: string, sourceAnchor?: AssistantCitationSourceAnchor) => boolean)
    | undefined;
  readonly environmentId: EnvironmentId;
  readonly htmlRender: HtmlRenderReference;
  readonly threadRef: ScopedThreadRef | undefined;
  readonly onFullscreenChange?: (fullscreen: boolean) => void;
}) {
  const gt = useGT();
  const { attachmentId, title } = props.htmlRender;
  const [width, setWidth] = useState(HTML_RENDER_COLUMN_WIDTH);
  const observeBox = (box: HTMLDivElement) => {
    setWidth(box.clientWidth);
    return observeResize(box, ([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
  };
  const [contentHeight, setContentHeight] = useState<number>();
  const [remembered] = useState(readRenderHeights);
  const knownHeight =
    contentHeight ?? remembered.get(renderHeightKey(props.environmentId, attachmentId, width));
  const height = htmlRenderFitHeight(props.htmlRender, width, knownHeight);
  const fileName = htmlRenderFileName(title);
  const resource = {
    _tag: "attachment" as const,
    attachmentId,
    fileName,
    mimeType: "text/html",
    disposition: "inline" as const,
  };
  const { environmentId } = props;
  // The frame keeps the first URL it loads, so later mints do not reload the page.
  const [loaded, setLoaded] = useState<{
    url: string;
    expiresAt: number;
    learnedRoute?: true;
  } | null>(null);
  const assetUrl = useLongLivedAssetUrl(loaded === null ? environmentId : null, resource);
  if (loaded === null && assetUrl._tag === "Success") {
    setLoaded({
      url: assetUrl.url,
      expiresAt: assetUrl.expiresAt,
      ...(assetUrl.learnedRoute ? { learnedRoute: true } : {}),
    });
  }
  const [prepared, setPrepared] = useState<{
    readonly environmentId: EnvironmentId;
    readonly grant: NonNullable<typeof loaded>;
    readonly source: HtmlRenderSource | null;
  } | null>(null);
  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- authorizes the exact issuer before the document can navigate
  useEffect(() => {
    if (!loaded?.learnedRoute) return;
    const controller = new AbortController();
    void prepareHtmlRenderSource(environmentId, loaded, controller.signal)
      .then((source) => {
        if (!controller.signal.aborted) setPrepared({ environmentId, grant: loaded, source });
      })
      .catch(() => {
        if (!controller.signal.aborted) setPrepared({ environmentId, grant: loaded, source: null });
      });
    return () => controller.abort();
  }, [environmentId, loaded]);

  const verified =
    prepared?.grant === loaded && prepared.environmentId === environmentId ? prepared : null;
  const source = loaded?.learnedRoute ? verified?.source : loaded ? { src: loaded.url } : null;
  const failed = (loaded === null && assetUrl._tag === "Failure") || verified?.source === null;
  const refresh = useAssetGrantRefresh(environmentId, resource);
  const [expandedSource, setExpandedSource] = useState<HtmlRenderSource | null>(null);
  const { onFullscreenChange } = props;
  // Tied to the viewer's lifetime: unmounting while expanded must still release
  // the timeline's follow pin, which a close handler alone never reaches.
  const expanded = expandedSource !== null;
  // oxlint-disable-next-line xcode/no-unreasoned-state-sync -- holds the parent's fullscreen pin while expanded and releases it on collapse or unmount
  useEffect(() => {
    if (!expanded) return;
    onFullscreenChange?.(true);
    return () => onFullscreenChange?.(false);
  }, [expanded, onFullscreenChange]);

  return (
    <div ref={observeBox} className="group/html-render relative" style={{ height }}>
      {source ? (
        <>
          {"file" in source ? (
            <div className="flex size-full flex-col">
              <OfflineHtmlFile file={source.file} title={title} />
            </div>
          ) : (
            <HtmlRenderDocument
              src={previewSrc(source.src, false)}
              verified={"verified" in source ? source.verified : undefined}
              title={title}
              threadRef={props.threadRef}
              environmentId={environmentId}
              onAskInSideChat={props.onAskInSideChat}
              onCite={props.onCite}
              className="block size-full"
              containScroll
              awaitingHeight={knownHeight === undefined}
              onContentHeight={(displayHeight, measured) => {
                // A held page asks for more than it gets, so its height would reopen it taller.
                const held = displayHeight < clampHtmlRenderFitHeight(measured.height);
                // Older published pages only send a height.
                rememberRenderHeight(
                  renderHeightKey(environmentId, attachmentId, measured.width ?? width),
                  held ? HTML_RENDER_MAX_FIT_HEIGHT : measured.height,
                );
                setContentHeight(displayHeight);
              }}
              onFullscreenChange={onFullscreenChange}
            />
          )}
          <div className="absolute end-2 top-2 flex gap-1 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover/html-render:opacity-100 pointer-coarse:opacity-100">
            <SharedTooltipTrigger
              render={
                <Button
                  aria-label={gt`Open full screen`}
                  size="icon-xs"
                  variant="glass"
                  onClick={async () => {
                    const expanded =
                      "file" in source ||
                      (loaded && loaded.expiresAt - Date.now() > MIN_URL_LIFE_MS)
                        ? source
                        : await refresh()
                            .then((grant) => grant && prepareHtmlRenderSource(environmentId, grant))
                            .catch(() => null);
                    if (expanded !== null) {
                      setExpandedSource(fullscreenSource(expanded));
                    } else
                      toastManager.add({
                        type: "error",
                        title: gt`Page unavailable`,
                        description: gt`Reconnect to the environment and try again.`,
                      });
                  }}
                />
              }
              label={
                <>
                  <T>Open full screen</T>
                </>
              }
              side="left"
            >
              <Maximize2Icon className="size-3.5" />
            </SharedTooltipTrigger>
          </div>
          {expandedSource !== null ? (
            <ExpandedHtmlRender
              environmentId={environmentId}
              resource={resource}
              source={expandedSource}
              htmlRender={props.htmlRender}
              threadRef={props.threadRef}
              onAskInSideChat={props.onAskInSideChat}
              onCite={props.onCite}
              onClose={() => setExpandedSource(null)}
            />
          ) : null}
        </>
      ) : failed ? (
        <p className="flex size-full items-center justify-center text-muted-foreground text-xs">
          <T>
            Unable to load <Var>{title}</Var>
          </T>
        </p>
      ) : null}
    </div>
  );
}

async function prepareHtmlRenderSource(
  environmentId: EnvironmentId,
  grant: { readonly url: string; readonly learnedRoute?: boolean },
  signal?: AbortSignal,
): Promise<HtmlRenderSource> {
  if (!grant.learnedRoute) return { src: grant.url };
  if (hostedAdmissionRequired(grant.url)) {
    await verifyPreviewIssuer(environmentId, grant.url);
    signal?.throwIfAborted();
    return { src: grant.url, verified: true };
  }
  const source = await prepareVerifiedPreviewSource(environmentId, grant.url, {
    html: true,
    ...(signal === undefined ? {} : { signal }),
  });
  return typeof source === "string" ? { src: source, verified: true } : { file: source };
}
