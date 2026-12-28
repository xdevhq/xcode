import { type Msg, msg } from "gt-i18n";

/** Asks before a harness keeps a login unencrypted, on a computer without a keychain. */
export const plaintextStorageQuestion = (harness: string, environment: string): Msg | string =>
  msg`${{ harness }} found no system keychain on ${{ environment }}. It can save your sign-in in a file there without encryption. Anyone who can read your files could use it.`;
