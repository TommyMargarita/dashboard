const API = window.PHOTO_API_BASE;
const slug = new URLSearchParams(location.search).get("album");
const unlockPanel = document.getElementById("unlock-panel");
const galleryPanel = document.getElementById("gallery-panel");
const unlockStatus = document.getElementById("unlock-status");
const galleryStatus = document.getElementById("gallery-status");
const form = document.getElementById("unlock-form");
const grid = document.getElementById("photo-grid");
let activeAlbum;

function setStatus(node, message, isError = false) {
  node.textContent = message;
  node.classList.toggle("error", isError);
}

async function apiFetch(path, options = {}) {
  const response = await fetch(API + path, { credentials: "include", ...options });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error || "That request could not be completed.");
  }
  return response;
}

async function unlock(password) {
  const response = await apiFetch("/api/albums/" + encodeURIComponent(slug) + "/unlock", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password })
  });
  await response.json();
  await showGallery();
}

async function showGallery() {
  const response = await apiFetch("/api/albums/" + encodeURIComponent(slug));
  activeAlbum = await response.json();
  document.title = activeAlbum.title + " | Tommy Margarita";
  document.getElementById("gallery-title").textContent = activeAlbum.title;
  document.getElementById("gallery-description").textContent = activeAlbum.description || "The original photos from a day worth remembering.";
  document.getElementById("album-title").textContent = activeAlbum.title;
  grid.replaceChildren();
  if (!activeAlbum.photos.length) {
    setStatus(galleryStatus, "This album is ready for its first photos.");
  } else {
    setStatus(galleryStatus, activeAlbum.photos.length + " original photo" + (activeAlbum.photos.length === 1 ? "" : "s"));
    for (const photo of activeAlbum.photos) {
      const card = document.createElement("article"); card.className = "photo-card";
      const image = document.createElement("img"); image.alt = photo.filename; image.loading = "lazy"; image.crossOrigin = "use-credentials";
      image.addEventListener("error", () => {
        const fallback = document.createElement("div"); fallback.className = "photo-preview-fallback";
        fallback.textContent = "Preview unavailable in this browser · download the original file";
        fallback.setAttribute("role", "img"); fallback.setAttribute("aria-label", "Preview unavailable for " + photo.filename);
        image.replaceWith(fallback);
      }, { once: true });
      image.src = API + "/api/albums/" + encodeURIComponent(slug) + "/photos/" + encodeURIComponent(photo.id);
      const meta = document.createElement("div"); meta.className = "photo-meta";
      const name = document.createElement("span"); name.className = "photo-name"; name.textContent = photo.filename;
      const link = document.createElement("a"); link.className = "photo-download"; link.href = "#"; link.textContent = "Download";
      link.addEventListener("click", async (event) => { event.preventDefault(); await downloadPhoto(photo, link); });
      meta.append(name, link); card.append(image, meta); grid.append(card);
    }
  }
  unlockPanel.hidden = true; galleryPanel.hidden = false;
}

function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob); const link = document.createElement("a");
  link.href = url; link.download = filename; document.body.append(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function downloadPhoto(photo, link) {
  const previous = link.textContent; link.textContent = "Preparing…"; link.setAttribute("aria-disabled", "true");
  try {
    const response = await apiFetch("/api/albums/" + encodeURIComponent(slug) + "/photos/" + encodeURIComponent(photo.id) + "?download=1");
    saveBlob(await response.blob(), photo.filename);
  } catch (error) { setStatus(galleryStatus, error.message, true); }
  finally { link.textContent = previous; link.removeAttribute("aria-disabled"); }
}

document.getElementById("zip-button").addEventListener("click", async (event) => {
  const link = document.createElement("a");
  link.href = API + "/api/albums/" + encodeURIComponent(slug) + "/download.zip";
  link.download = (slug || "album") + ".zip";
  link.rel = "noopener";
  document.body.append(link); link.click(); link.remove();
  setStatus(galleryStatus, "Your ZIP download has started. Photo originals are stored without recompression.");
});

form.addEventListener("submit", async (event) => {
  event.preventDefault(); const button = form.querySelector("button"); button.disabled = true; setStatus(unlockStatus, "Checking password…");
  try { await unlock(document.getElementById("album-password").value); }
  catch { setStatus(unlockStatus, "That password could not be verified. Check it and try again.", true); }
  finally { button.disabled = false; }
});

if (!slug) { form.hidden = true; setStatus(unlockStatus, "This album link is incomplete. Return to the album list and choose an album.", true); }
else { showGallery().catch(() => {}); }
