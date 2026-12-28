import { EnvironmentId } from "@xcode/contracts";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import {
  DraftId,
  type ComposerFileAttachment,
  type ComposerImageAttachment,
} from "../../composerDraftStore";
import { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";
import { ComposerAttachmentFileList, ComposerAttachmentMediaRow } from "./ComposerAttachmentStrip";
import { cdp } from "vite-plus/test/browser";

it("shows a draft upload failure when the connection loses upload capability", async () => {
  const environmentId = EnvironmentId.make("environment");
  const file = new File(["test"], "attachment.txt", { type: "text/plain" });
  const previous = useAttachmentUploadStore.getState();
  using _upload = {
    [Symbol.dispose]: () => useAttachmentUploadStore.setState(previous),
  };
  useAttachmentUploadStore.setState({
    uploadsByImageId: {
      attachment: { status: "failed", environmentId, reason: "Upload rejected (410)" },
    },
  });
  await using screen = await render(
    <div className="dark">
      <ComposerAttachmentFileList
        files={[
          {
            id: "attachment",
            type: "file",
            name: file.name,
            mimeType: file.type,
            sizeBytes: file.size,
            file,
          },
        ]}
        resolvedTheme="dark"
        supportsAttachmentUploads={false}
        maxFileAttachmentBytes={null}
        fileStagingLimit={null}
        environmentId={environmentId}
        attachmentDraftTarget={DraftId.make("draft")}
        canOperateThread={true}
        onPreviewFile={() => {}}
        onRemoveFile={() => {}}
      />
    </div>,
  );

  const retry = screen.getByRole("button", { name: "Retry upload for attachment.txt" });
  await expect.element(screen.getByText("Upload rejected (410)")).toBeVisible();
  await expect.element(retry).toBeVisible();
  await expect.element(retry).toBeDisabled();
});

it("lays a right-to-left attached file name out right to left", async () => {
  const name = "تقرير المبيعات للربع الأول من السنة المالية الحالية.pdf";
  const file = {
    type: "file",
    id: "file-1",
    name,
    mimeType: "application/pdf",
    sizeBytes: 5,
    file: new File(["%PDF-"], name, { type: "application/pdf" }),
  } satisfies ComposerFileAttachment;
  await using screen = await render(
    <ComposerAttachmentFileList
      files={[file]}
      resolvedTheme="light"
      supportsAttachmentUploads={false}
      maxFileAttachmentBytes={null}
      fileStagingLimit={null}
      environmentId={EnvironmentId.make("environment")}
      attachmentDraftTarget={DraftId.make("draft")}
      canOperateThread
      onPreviewFile={() => {}}
      onRemoveFile={() => {}}
    />,
  );
  await expect.element(screen.getByText(name, { exact: true })).toHaveAttribute("dir", "rtl");
});

it("opens a picture tapped in the middle on touch screens instead of removing it", async () => {
  await using _touch = {
    [Symbol.asyncDispose]: async () => {
      await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: false });
    },
  };
  await cdp().send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
  const image: ComposerImageAttachment = {
    type: "image",
    id: "image-1",
    name: "picture.png",
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: "data:image/png;base64,AAAA",
    file: new File(["image"], "picture.png", { type: "image/png" }),
  };
  await using screen = await render(
    <ComposerAttachmentMediaRow
      images={[image]}
      expandedImages={[image]}
      preparingImages={[]}
      videos={[]}
      pendingSnapShotAnimations={[]}
      pendingSnapShotIds={[]}
      uncommittedSnapShotIds={[]}
      nonPersistedImageIds={[]}
      snapShotAnimations={false}
      supportsAttachmentUploads={false}
      maxFileAttachmentBytes={null}
      environmentId={EnvironmentId.make("environment")}
      attachmentDraftTarget={DraftId.make("draft")}
      canOperateThread
      onCopySnapshot={async () => {}}
      onSaveImageEdit={async () => null}
      onExpandImage={() => {}}
      onFileOpen={() => {}}
      onRemoveImage={() => {}}
      onRemoveFile={() => {}}
    />,
  );
  const preview = screen.getByRole("button", { name: "Preview picture.png" }).element();
  const remove = screen.getByRole("button", { name: "Remove picture.png" }).element();
  const buttonAtCenterOf = (element: Element) => {
    const box = element.getBoundingClientRect();
    return document
      .elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
      ?.closest("button");
  };
  expect(buttonAtCenterOf(preview)).toBe(preview);
  expect(buttonAtCenterOf(remove)).toBe(remove);
});
