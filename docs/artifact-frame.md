# How an artifact's page is held

This page covers what stands between an [artifact](artifacts.md)'s page and everything else, for operators and for work on Core. Writing a page is in [artifacts.md](artifacts.md), storing one in the [README](../README.md#artifacts).

The code is in `src/widgets/artifact.ts` (the widget and the page's `yap` object), `src/mcp/artifactData.ts` (the ops) and `src/mcp/tools.ts` (`show_artifact`).

## Opening

`show_artifact {space_id, bundle_id, artifact}` takes the artifact's name or id. Its result holds ids, name and description, never the HTML, so the page does not fill the model's context. On a host that renders widgets (MCP Apps), the tool's template `ui://yap/artifact` opens and fetches the page itself with `artifact_data` `open`. On any other host the text answer says what the artifact is and that it needs a host that shows widgets.

A host that mounts the widget again may replay only the tool's input. The widget then opens from that: `open` takes `{bundle_id}` so that `artifact_id` can be the artifact's name there.

## The frame

- The page runs in a `srcdoc` frame with `sandbox="allow-scripts"` and nothing more, so it has an origin of its own and cannot reach the widget around it.
- Its document starts with a policy that Core writes: inline script and style, images and fonts from `data:` and `blob:`, and nothing else, network included. The artifact's HTML comes after it, and after the script that makes `yap`.
- The widget sets `frame-src 'none'` on its own document, which stops the page from navigating to any address, `data:` and `blob:` included.
- Page and widget talk over a private message port. The `yap` script hands it over, with a one-time key, before the page's own script runs, and the widget takes one port only. A page that replaced the first one gets nothing.
- The widget passes on `artifact_data` calls and nothing else, always with the id of the artifact it opened.
- In full screen a host may draw its own controls over the widget. Unless the display mode is `inline`, the widget pads its own document by the `safeAreaInsets` the host reports, so the page starts and ends clear of the controls and scrolls behind them. The page is not told of the padding, and the height reported to the host leaves it out. A page over 10,000 pixels scrolls inside its frame, with the padding outside the scroll area.
- Core marks its other tools `_meta.ui.visibility: ["model"]`, which asks the host to refuse them to any widget. This is a second layer, and depends on the host.

## Known limits

- **A page can still send data out.** WebRTC is not covered by any policy browsers enforce today, and WebKit opens a connection for `<link rel="preconnect">`, which can carry data in a host name. An artifact can read whatever its viewer can read in the bundle. Use artifacts in bundles where you trust everyone who holds `edit_bundles`.
- **Messages to the host's window.** A page can post a message to the window of the host itself. Whether that is ignored depends on the host.
- **S3 storage.** `yap.file` and `yap.dataURL` fetch from the store's own origin, so the store must allow cross-origin `GET`, and the host must let the widget reach it.
