# Artifacts in the chat

An artifact is a small HTML page that belongs to a bundle and works on it. This page covers how one is shown and what its page can do. Storing and editing artifacts is in the [README](../README.md#artifacts).

The code is in `src/widgets/artifact.ts` (the widget and the page's `yap` object), `src/mcp/artifactData.ts` (the ops) and `src/mcp/tools.ts` (`show_artifact`).

## Opening

`show_artifact {space_id, bundle_id, artifact}` takes the artifact's name or id. Its result holds ids, name and description, never the HTML, so the page does not fill the model's context. On a host that renders widgets (MCP Apps), the tool's template `ui://yap/artifact` opens and fetches the page itself with `artifact_data` `open`. On any other host the text answer says what the artifact is and that it needs a host that shows widgets.

A host that mounts the widget again may replay only the tool's input. The widget then opens from that: `open` takes `{bundle_id}` so that `artifact_id` can be the artifact's name there.

## What a page can use

The page gets one object, `yap`, before any of its own script runs.

| | |
|---|---|
| `yap.call(op, params)` | Runs any op of `artifact_data` except `open`, and resolves with its result. Rejects with an `Error` carrying `code` and `message` (and `details` where there are any) |
| `yap.file(id)` | A file of the bundle as a `Blob`. Takes the file's id, or the `file://` reference an item holds |
| `yap.context` | `{name, description, bundle: {name}, item_types, role, theme}`. `role` is the viewer's capabilities on the bundle, `theme` is `"light"` or `"dark"` as it was when the page opened |

```html
<ul id="list"></ul>
<script>
(async () => {
  const { data } = await yap.call("query_items", { item_type: "Todos" });
  for (const todo of data) {
    const li = document.createElement("li");
    li.textContent = todo.values.title;
    li.onclick = async () => {
      await yap.call("update_items", { updates: [{ id: todo.id, set: { done: true } }] });
      li.style.textDecoration = "line-through";
    };
    if (todo.values.photo) {
      const img = new Image();
      img.src = URL.createObjectURL(await yap.file(todo.values.photo));
      li.append(img);
    }
    list.append(li);
  }
})();
</script>
```

- **Rights.** Every call runs as the viewer. A viewer without `edit_items` gets `forbidden` from a write, so check `yap.context.role` before offering one.
- **Limits.** At most 20 calls run at once and 120 start in any 60 seconds, files included. A call over either limit rejects with `too_many_requests`.
- **Height.** The frame follows the page's height, up to 10,000 pixels; past that the page scrolls. A page sized by its viewport (`100vh`) gets a frame a few hundred pixels tall.
- **Theme.** The page starts black on white. For a dark one, read `yap.context.theme` and set `color-scheme` on the root element.
- **Errors.** An error the page does not catch, a rejected call included, is shown as a line above it. WebKit (Safari, and every browser on iPhone) hides the text of an error thrown outside a promise; inside an `async` function it is shown.

## How the page is held

- It runs in a `srcdoc` frame with `sandbox="allow-scripts"` and nothing more, so it has an origin of its own and cannot reach the widget around it.
- Its document starts with a policy that Core writes: inline script and style, images and fonts from `data:` and `blob:`, and nothing else, network included. The artifact's HTML comes after it, and after the script that makes `yap`.
- The widget sets `frame-src 'none'` on its own document, which stops the page from navigating to any address, `data:` and `blob:` included.
- Page and widget talk over a private message port. The `yap` script hands it over, with a one-time key, before the page's own script runs, and the widget takes one port only. A page that replaced the first one gets nothing.
- The widget passes on `artifact_data` calls and nothing else, always with the id of the artifact it opened.
- Core marks its other tools `_meta.ui.visibility: ["model"]`, which asks the host to refuse them to any widget. This is a second layer, and depends on the host.

## Known limits

- **A page can still send data out.** WebRTC is not covered by any policy browsers enforce today, and WebKit opens a connection for `<link rel="preconnect">`, which can carry data in a host name. An artifact can read whatever its viewer can read in the bundle. Use artifacts in bundles where you trust everyone who holds `edit_bundles`.
- **Messages to the host's window.** A page can post a message to the window of the host itself. Whether that is ignored depends on the host.
- **Not available to a page:** browser storage, outside scripts, styles or fonts, `eval`, workers, frames, form submits, new windows, `alert` and `confirm`.
- **S3 storage.** `yap.file` fetches from the store's own origin, so the store must allow cross-origin `GET`, and the host must let the widget reach it.
