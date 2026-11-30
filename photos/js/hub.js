const api = window.PHOTO_API_BASE;
const list = document.getElementById("album-list");

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

async function loadAlbums() {
  try {
    const response = await fetch(api + "/api/albums", { credentials: "include" });
    if (!response.ok) throw new Error("The album list could not be loaded.");
    const albums = await response.json();
    list.replaceChildren();
    if (!albums.length) {
      list.append(element("p", "notice", "No albums have been shared yet. Check back soon."));
      return;
    }
    albums.forEach((album) => {
      const card = element("a", "album-card");
      card.href = "album.html?album=" + encodeURIComponent(album.slug);
      const lock = element("span", "album-lock", "PRIVATE ALBUM");
      const title = element("h2", "", album.title);
      const description = element("p", "", album.description || "Enter the album password to view these photos.");
      const action = element("span", "album-action", "Open album →");
      card.append(lock, title, description, action);
      list.append(card);
    });
  } catch (error) {
    list.replaceChildren(element("p", "notice error", "Albums are temporarily unavailable. Please try again shortly."));
  }
}

loadAlbums();
