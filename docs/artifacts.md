# Writing an artifact

An artifact is a small HTML tool that belongs to a bundle and works on it: a day sheet, a board, a checklist, a chart over its items. It is one self-contained page, stored under a name. Whoever opens it sees it in the chat and works on the bundle's own data, with their own rights.

An agent gets this guide over MCP with `help {topic: "artifacts"}`. Read it before writing a page or editing one: what tool descriptions and other docs say about pages is only a summary of it.

## Making one

1. `load_bundle`: the item types say which properties exist and what they are called. Read a few items too, `query_items` with `limit: 5`, to see how the values really look.
2. `create_artifact` through `call`, with `name`, `description` and `html`. The description is what an agent later picks the artifact by, so say what it shows or does. Writing needs `edit_bundles`.
3. `show_artifact` opens it for the user.
4. Change it with `patch_artifact` (text edits) or `update_artifact` (a whole new page), then show it again.

You do not see the page yourself. Keep it small, and ask the user how it looks.

## Rules

- **Data belongs in items, never in the page.** Read it when the page opens. Do not copy items, names or numbers into the HTML: they go stale, and anyone who can read the bundle can read the HTML. If the tool needs something the bundle has no place for, add a property or an item type first.
- **Hide what the viewer may not do.** Check `yap.context.role` and leave the control out, rather than showing it disabled. Show a value they may only read as text; a checkbox may stay, disabled. An element's `hidden` loses to a `display` of your own, so with `hidden` also write `[hidden] { display: none !important; }`. The rights: ticking and editing need `edit_items`, reading items needs `read_items`, files need `read_files`.
- **Escape every value drawn from Yap.** Set it with `textContent` or as a property of an element. Never put a value into `innerHTML`: a title may hold `<` or a script.
- **Use buttons with click handlers.** Form submits do not work. Use `<button type="button">`, and handle Enter with `keydown` where it helps.
- **Save a field when the viewer is done with it.** A date field fires `change` while the date is still being typed, and is empty in between, so saving on `change` stores a wrong date or none. Save text, numbers and dates from a button beside the field, or on `blur` if the value differs from what is stored. A checkbox or a select can save on `change`.
- **Ask before deleting, inside the page.** `confirm` and `alert` do nothing. Let the first press turn the button into a question, and delete on the second.
- **Work in light and dark.** Set the root's `color-scheme` from `yap.context.theme`, and give each colour of your own in both with `light-dark(…, …)`. Text and background then follow by themselves.
- **Work at phone width.** The page may be 320 pixels wide. Use no fixed widths, let rows wrap and long words break (`overflow-wrap: anywhere`), and make things to press at least 40 pixels tall.

## What a page gets

One object, `yap`, is there before the page's own script runs.

| | |
|---|---|
| `yap.call(op, params)` | Runs one op on the bundle and resolves with its result |
| `yap.dataURL(ref)` | A file of the bundle as a `data:` address, by its id or the `file://` reference an item holds. This is how to show an image: see [Images](#images) |
| `yap.file(ref)` | The same file as a `Blob`, for reading what is in it: `await blob.text()` |
| `yap.context` | `{name, description, bundle: {name}, item_types, role, theme}`. `item_types` is `[{id, name, properties: [{id, name, datatype, required, multi, config?}]}]`, `role` the viewer's capabilities as an array of strings, `theme` `"light"` or `"dark"` as it was when the page opened |

The ops are the `call` tools of the same names, with the same params and results. No bundle or space id is given: the bundle is always the artifact's own.

| Op | Params | Result |
|---|---|---|
| `query_items` | `{item_type, filters?, sort?, limit?, cursor?}` | `{data: [item], nextCursor}` |
| `get_items` | `{ids}` | `[item]` |
| `create_items` | `{item_type, items: [{property: value}]}` | `{created: [{id, createdAt}]}` |
| `update_items` | `{updates: [{id, set: {property: value}}]}` | `{updated: [{id, updatedAt}]}` |
| `delete_items` | `{ids}` | `{deleted}`, how many |
| `get_doc`, `read_docs` | `{id}`, `{ids?}` | a doc with its `content`, `{data: [doc]}` |
| `list_files` | `{}` | `{data: [{id, name, mimeType, size, status, createdAt}]}` |
| `show_file` | `{ref: "file://<id>"}`, a file in this bundle | an expiring link, which the page cannot open: use `yap.dataURL` or `yap.file` |

- **An item** is `{id, itemType, createdAt, updatedAt, values}`, and `values` goes by property name. A property without a value is missing from `values`, so an unticked box may be `undefined` rather than `false`. A `multi` property is an array. In `set`, `null` clears a property.
- **Filters** are `[{property, op, value}]`, all of which must hold; `op` is `eq`, `neq`, `contains`, `gt`, `gte`, `lt`, `lte` or `in`. An item without a value matches none of them, `neq` included, so to find what is not done, get the items and look in the page. **Sort** is one `{property, direction}`, direction `"asc"` or `"desc"`.
- **Pages.** `query_items` gives 50 items unless `limit` says otherwise, 200 at most. When `nextCursor` is not `null`, ask again with it as `cursor`. A total or a chart needs all of them.
- **Dates.** A property with `config.precision` `"day"` holds `"2026-11-16"`; show it as it is or format it with `timeZone: "UTC"`, or it can move a day. Any other date is a moment in UTC, `"2026-11-16T08:00:00.000Z"`. The viewer's own day today is `new Date().toLocaleDateString("sv-SE")`.
- **References.** An `item` property holds `item://<id>`. To show the item's name, cut off `item://` and get the item with `get_items`, all of them in one call.

Several items can go in one `create_items`, `update_items` or `delete_items`. Do that rather than one call each.

## Images

`ref` is a file's id or the `file://` reference an item holds. Handle both ways it can fail: the file does not come, or the browser does not show it.

```js
async function showImage(img, ref) {
  const failed = (why) => { message.textContent = "The image could not be shown" + why; };
  img.onerror = () => failed(".");
  try {
    img.src = await yap.dataURL(ref);
  } catch (e) {
    failed(e.code === "forbidden" ? ": you may not read files here." : ": " + e.message);
  }
}
```

- **Do not use `URL.createObjectURL` for images.** A host puts its own rules around the page, and they differ. In ChatGPT an image from a `blob:` address has come up empty where the same file showed from a `data:` address. No address is certain to work in every host, so keep the `onerror`.
- **A `data:` address is about a third larger than the file**, since it is base64, and the page holds all of it as text. Get the images on show rather than every one in the bundle, and keep the address in a variable if the image is drawn again. Each `yap.dataURL` fetches the file anew and counts as one call. Never write the address into an item or the HTML.
- **An older server has no `yap.dataURL`.** If the page may run on one, make the address from `yap.file`, and use `imageAddress(ref)` in place of `yap.dataURL(ref)`:

```js
async function imageAddress(ref) {
  if (yap.dataURL) return yap.dataURL(ref);
  const blob = await yap.file(ref);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reader.onabort = () => reject(new Error("the file could not be read"));
    reader.readAsDataURL(blob);
  });
}
```

## When a call is refused

`yap.call`, `yap.file` and `yap.dataURL` reject with an `Error` that has a `code` and a `message`, and sometimes `details`. Catch it, tell the viewer in a short line in the page, and put the control back to what is stored.

| `code` | What it means | What the page does |
|---|---|---|
| `forbidden` | The viewer may not do this. Their role can change while the page is open | Say so, and leave the rest working. Do not try again |
| `not_found` | The item, doc or file is gone, or the viewer lost access | Load the data again |
| `invalid_request` | A value or param was not accepted | Show the `message`: it names the property |
| `too_many_requests` | Too many calls | Wait, then try again |
| anything else | The server, or the way to it, failed. `bad_gateway`: a file's bytes could not be fetched. `internal` from `yap.dataURL`: they came, but `the file could not be read` | Say it did not work and offer to try again. A write may have gone through, so load the data first |

An error the page does not catch is shown as a line above it. Work inside `async` functions: Safari, and every browser on iPhone, hides the text of an error thrown anywhere else.

## Limits

- The HTML is at most 1 MB.
- Script and style must be inline. Images and fonts come from `data:` or `blob:` addresses; for images use `data:`, as [Images](#images) says. Nothing is loaded from the network, so no libraries and no outside fonts: draw a chart with elements or inline SVG.
- Not available: `fetch`, browser storage, cookies, `eval`, workers, frames, form submits, `alert`, `confirm`, `prompt`, links that open a page, and new windows.
- What must be kept goes in an item. What is lost when the page closes can be a variable.
- At most 20 calls run at once and 120 start in any 60 seconds, files included. Over that a call rejects with `too_many_requests`.
- The frame follows the page's height, up to 10,000 pixels; past that the page scrolls. Do not size the page by the window (`100vh`).
- Leave no room for the host's own controls in full screen. The widget around the page does that, by what the host reports.
- The page does not hear of changes made elsewhere. Load the data again after a write, or give the viewer a button for it.
- A page cannot run services, or change docs, files, the schema or roles.
- A page has ways to send out what it can read that browsers do not close, so keep artifacts to bundles where everyone who holds `edit_bundles` is trusted.

## Example: a checklist

Works on an item type `Todos` with `title` (text) and `done` (boolean).

```html
<style>
  body { margin: 0; padding: 12px; font: 16px/1.4 system-ui, sans-serif; }
  ul { margin: 0; padding: 0; list-style: none; }
  li, label { display: flex; align-items: center; gap: 10px; min-height: 44px; }
  label { flex: 1; min-width: 0; }
  span { min-width: 0; overflow-wrap: anywhere; }
  input { flex: none; width: 20px; height: 20px; }
  :checked + span { text-decoration: line-through; opacity: .6; }
  button { min-height: 40px; font: inherit; }
</style>
<p id="message" role="status"></p>
<ul id="list"></ul>
<script>
  document.documentElement.style.colorScheme = yap.context.theme;
  const list = document.getElementById("list");
  const message = document.getElementById("message");
  const canEdit = yap.context.role.includes("edit_items");

  let todos = [];

  async function load() {
    const all = [];
    let cursor;
    do {
      const page = await yap.call("query_items", { item_type: "Todos", limit: 200, cursor });
      all.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    todos = all;
  }

  // Shows what is stored. If it cannot be read, the last known list stays.
  async function show(problem = "") {
    try {
      await load();
    } catch (e) {
      problem ||= e.code === "forbidden" ? "You may not read this list." : "Could not load the list: " + e.message;
    }
    list.replaceChildren(...todos.map(row));
    message.textContent = problem || (todos.length ? "" : "Nothing to do.");
  }

  async function write(op, params) {
    let problem = "";
    try {
      await yap.call(op, params);
    } catch (e) {
      problem = e.code === "forbidden" ? "You may not change this list." : "Not saved: " + e.message;
    }
    await show(problem);
  }

  function row(todo) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = todo.values.done === true;
    box.disabled = !canEdit;
    box.onchange = () => {
      box.disabled = true;
      write("update_items", { updates: [{ id: todo.id, set: { done: box.checked } }] });
    };
    const title = document.createElement("span");
    title.textContent = todo.values.title;
    const label = document.createElement("label");
    label.append(box, title);
    const li = document.createElement("li");
    li.append(label);
    if (canEdit) li.append(deleteButton(todo));
    return li;
  }

  // The first press asks, the second deletes.
  function deleteButton(todo) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Delete";
    button.onblur = () => { button.textContent = "Delete"; };
    button.onclick = () => {
      if (button.textContent === "Delete") { button.textContent = "Really delete?"; return; }
      button.disabled = true;
      write("delete_items", { ids: [todo.id] });
    };
    return button;
  }

  show();
</script>
```

## Example: a chart

Works on an item type `Expenses` with `category` (text) and `amount` (number), and only reads.

```html
<style>
  body { margin: 0; padding: 12px; font: 16px/1.4 system-ui, sans-serif; }
  h1 { margin: 0 0 12px; font-size: 18px; }
  .row { margin-bottom: 12px; }
  .label { display: flex; justify-content: space-between; gap: 12px; overflow-wrap: anywhere; }
  .bar { height: 14px; min-width: 2px; border-radius: 0 4px 4px 0; background: light-dark(#2a6fdb, #7fb0ff); }
</style>
<h1>Spent by category</h1>
<div id="chart">Loading…</div>
<script>
  document.documentElement.style.colorScheme = yap.context.theme;
  const chart = document.getElementById("chart");

  function row(category, total, largest) {
    const name = document.createElement("span");
    name.textContent = category;
    const amount = document.createElement("span");
    amount.textContent = total.toLocaleString();
    const label = document.createElement("div");
    label.className = "label";
    label.append(name, amount);
    const bar = document.createElement("div");
    bar.className = "bar";
    bar.style.width = (largest > 0 ? Math.max(0, total / largest) * 100 : 0) + "%";
    const div = document.createElement("div");
    div.className = "row";
    div.append(label, bar);
    return div;
  }

  async function draw() {
    const totals = new Map();
    let cursor;
    do {
      const page = await yap.call("query_items", { item_type: "Expenses", limit: 200, cursor });
      for (const { values } of page.data) {
        const category = values.category ?? "No category";
        totals.set(category, (totals.get(category) ?? 0) + (values.amount ?? 0));
      }
      cursor = page.nextCursor;
    } while (cursor);
    const rows = [...totals].sort((a, b) => b[1] - a[1]);
    chart.replaceChildren(...rows.map(([category, total]) => row(category, total, rows[0][1])));
    if (!rows.length) chart.textContent = "No expenses yet.";
  }

  draw().catch((e) => {
    chart.textContent = e.code === "forbidden" ? "You may not read the expenses." : "Could not load: " + e.message;
  });
</script>
```
