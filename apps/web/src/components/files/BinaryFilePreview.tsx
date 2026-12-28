import { useState } from "react";
import { FileSurfaceLoading } from "./fileSurfaceChrome";
import { lazyPanel } from "~/lib/lazyPanel";

const BinaryViewer = lazyPanel(() => import("./BinaryViewer"), <FileSurfaceLoading />);

export function BinaryFilePreview(props: {
  readonly src: string;
  readonly name: string;
  readonly kind: "archive" | "sqlite";
  readonly onRetry?: () => void;
  readonly onLoad?: () => void;
  readonly isLocalFile?: boolean;
}) {
  const [loadAnyway, setLoadAnyway] = useState(false);
  const allowLargeFile = props.isLocalFile === true || loadAnyway;
  return (
    <BinaryViewer
      key={JSON.stringify([props.src, allowLargeFile])}
      {...props}
      allowLargeFile={allowLargeFile}
      onLoadAnyway={() => setLoadAnyway(true)}
    />
  );
}
