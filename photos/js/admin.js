const API = window.PHOTO_API_BASE;
const loginPanel = document.getElementById("login-panel");
const adminPanel = document.getElementById("admin-panel");
const albumsNode = document.getElementById("admin-albums");

function node(tag, cls, text) { const item = document.createElement(tag); if (cls) item.className = cls; if (text !== undefined) item.textContent = text; return item; }
function setStatus(id, message, error = false) { const item = document.getElementById(id); item.textContent = message; item.classList.toggle("error", error); }

async function apiFetch(path, options = {}) {
  const response = await fetch(API + path, { credentials: "include", ...options });
  if (!response.ok) { const data = await response.json().catch(() => ({})); throw new Error(data.error || "That request could not be completed."); }
  return response;
}

function showAdmin() { loginPanel.hidden = true; adminPanel.hidden = false; }
function showLogin() { loginPanel.hidden = false; adminPanel.hidden = true; }

async function loadAlbums() {
  const response = await apiFetch("/api/admin/albums"); const albums = await response.json(); albumsNode.replaceChildren();
  if (!albums.length) { albumsNode.append(node("p", "notice", "No albums yet. Create the first one above.")); return; }
  for (const album of albums) {
    const section = node("section", "admin-album");
    const head = node("div", "admin-album-head"); const details = node("div");
    details.append(node("h2", "", album.title), node("p", "", album.description || "No description"));
    const actions = node("div"); actions.style.display = "flex"; actions.style.flexWrap = "wrap"; actions.style.gap = "8px";
    const share = node("button", "quiet-button", "Copy share link"); share.type = "button";
    share.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(new URL("album.html?album=" + encodeURIComponent(album.slug), location.href).href); setStatus("admin-status", "Share link copied. Send the album password separately."); }
      catch { setStatus("admin-status", "Could not copy automatically. Share link: " + new URL("album.html?album=" + encodeURIComponent(album.slug), location.href).href, true); }
    });
    const removeAlbum = node("button", "danger-button", "Delete album"); removeAlbum.type = "button";
    removeAlbum.addEventListener("click", async () => {
      if (!confirm("Permanently delete “" + album.title + "” and all " + album.photos.length + " original photo(s)? This cannot be undone.")) return;
      try { await apiFetch("/api/admin/albums/" + encodeURIComponent(album.id), { method: "DELETE" }); setStatus("admin-status", "Album and its photos deleted."); await loadAlbums(); }
      catch (error) { setStatus("admin-status", error.message, true); }
    });
    actions.append(share, removeAlbum); head.append(details, actions); section.append(head);

    const edit = node("form", "upload-form");
    const editTitle = node("input"); editTitle.value = album.title; editTitle.maxLength = 120; editTitle.setAttribute("aria-label", "Album title"); editTitle.required = true;
    const editDescription = node("input"); editDescription.value = album.description || ""; editDescription.maxLength = 1000; editDescription.placeholder = "Description"; editDescription.setAttribute("aria-label", "Album description");
    const editPassword = node("input"); editPassword.type = "password"; editPassword.placeholder = "New password (leave blank to keep current)"; editPassword.minLength = 8; editPassword.autocomplete = "new-password"; editPassword.setAttribute("aria-label", "New album password");
    const editButton = node("button", "quiet-button", "Save details"); editButton.type = "submit";
    edit.append(editTitle, editDescription, editPassword, editButton);
    edit.addEventListener("submit", async (event) => {
      event.preventDefault(); editButton.disabled = true;
      try {
        await apiFetch("/api/admin/albums/" + encodeURIComponent(album.id), { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: editTitle.value, description: editDescription.value, password: editPassword.value }) });
        editPassword.value = ""; setStatus("admin-status", "Album details saved."); await loadAlbums();
      } catch (error) { setStatus("admin-status", error.message, true); }
      finally { editButton.disabled = false; }
    });
    section.append(edit);

    const upload = node("form", "upload-form");
    const fileInput = node("input"); fileInput.type = "file"; fileInput.multiple = true; fileInput.accept = ".jpg,.jpeg,.png,.webp,.heic,.heif,.dng,image/jpeg,image/png,image/webp"; fileInput.setAttribute("aria-label", "Choose photos to upload");
    const uploadButton = node("button", "button", "Upload photos"); uploadButton.type = "submit";
    const progress = node("progress", "upload-progress"); progress.max = 1; progress.value = 0; progress.hidden = true;
    upload.append(fileInput, uploadButton, progress);
    upload.addEventListener("submit", async (event) => {
      event.preventDefault(); const files = Array.from(fileInput.files || []); if (!files.length) return;
      if (files.some((file) => file.size > 25 * 1024 * 1024)) { setStatus("admin-status", "Each photo must be smaller than 25 MB.", true); return; }
      uploadButton.disabled = true; progress.hidden = false; progress.max = files.length; progress.value = 0;
      try {
        for (let i = 0; i < files.length; i++) {
          const file = files[i]; setStatus("admin-status", "Uploading " + (i + 1) + " of " + files.length + " · " + file.name);
          await apiFetch("/api/admin/albums/" + encodeURIComponent(album.id) + "/photos", { method: "PUT", headers: { "Content-Type": file.type || "application/octet-stream", "X-File-Name": encodeURIComponent(file.name), "X-File-Size": String(file.size) }, body: file });
          progress.value = i + 1;
        }
        fileInput.value = ""; setStatus("admin-status", files.length + " photo(s) uploaded with their original file bytes."); await loadAlbums();
      } catch (error) { setStatus("admin-status", error.message, true); await loadAlbums(); }
      finally { uploadButton.disabled = false; progress.hidden = true; }
    });
    section.append(upload);
    const photoList = node("div", "admin-photo-list");
    for (const photo of album.photos) {
      const row = node("div", "admin-photo"); row.append(node("span", "", photo.original_filename + " · " + (photo.byte_size / (1024 * 1024)).toFixed(1) + " MB"));
      const remove = node("button", "danger-button", "Delete"); remove.type = "button";
      remove.addEventListener("click", async () => {
        if (!confirm("Permanently delete the original “" + photo.original_filename + "”?")) return;
        try { await apiFetch("/api/admin/albums/" + encodeURIComponent(album.id) + "/photos/" + encodeURIComponent(photo.id), { method: "DELETE" }); setStatus("admin-status", "Photo deleted."); await loadAlbums(); }
        catch (error) { setStatus("admin-status", error.message, true); }
      });
      row.append(remove); photoList.append(row);
    }
    if (album.photos.length) section.append(photoList);
    albumsNode.append(section);
  }
}

document.getElementById("login-form").addEventListener("submit", async (event) => {
  event.preventDefault(); const button = event.currentTarget.querySelector("button"); button.disabled = true; setStatus("login-status", "Signing in…");
  try {
    await apiFetch("/api/admin/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: document.getElementById("admin-password").value }) });
    document.getElementById("admin-password").value = ""; showAdmin(); await loadAlbums();
  } catch (error) { setStatus("login-status", error.message, true); }
  finally { button.disabled = false; }
});

document.getElementById("logout-button").addEventListener("click", async () => {
  try { await apiFetch("/api/admin/logout", { method: "POST" }); } catch {}
  showLogin(); setStatus("login-status", "You have signed out.");
});

document.getElementById("create-form").addEventListener("submit", async (event) => {
  event.preventDefault(); const form = event.currentTarget; const button = form.querySelector("button"); button.disabled = true;
  try {
    const response = await apiFetch("/api/admin/albums", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: document.getElementById("new-title").value, description: document.getElementById("new-description").value, password: document.getElementById("new-password").value }) });
    const album = await response.json(); form.reset(); setStatus("admin-status", "Album created. Share link: " + new URL("album.html?album=" + encodeURIComponent(album.slug), location.href).href + " — send its password separately."); await loadAlbums();
  } catch (error) { setStatus("admin-status", error.message, true); }
  finally { button.disabled = false; }
});

apiFetch("/api/admin/albums").then(() => { showAdmin(); return loadAlbums(); }).catch(() => showLogin());

