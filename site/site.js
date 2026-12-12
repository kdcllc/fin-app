// Small enhancements; the page works without them.
(function () {
  var RELEASE_API = "https://api.github.com/repos/kdcllc/fin-app/releases/latest";

  // Show a labelled placeholder where a screenshot hasn't been added yet.
  document.querySelectorAll(".shot img").forEach(function (img) {
    function swap() {
      if (!img.parentNode) return;
      var box = document.createElement("div");
      box.className = "shot__placeholder";
      box.setAttribute("role", "img");
      box.setAttribute("aria-label", img.alt);
      var label = document.createElement("span");
      label.className = "shot__placeholder-label";
      label.textContent = "Screenshot coming soon";
      var text = document.createElement("span");
      text.textContent = img.alt;
      box.appendChild(label);
      box.appendChild(text);
      img.replaceWith(box);
    }
    if (img.complete && img.naturalWidth === 0) swap();
    else img.addEventListener("error", swap);
  });

  // Work out this visitor's system to suggest the right download.
  var ua = navigator.userAgent;
  var os = /Windows/i.test(ua)
    ? "windows"
    : /Mac OS X|Macintosh/i.test(ua) && !/iPhone|iPad/i.test(ua)
      ? "mac"
      : /Linux/i.test(ua) && !/Android/i.test(ua)
        ? "linux"
        : null;
  var names = { windows: "Windows", mac: "macOS", linux: "Linux" };

  if (os) {
    var suggested = document.querySelector('.download[data-asset="' + os + '"]');
    if (suggested) suggested.classList.add("download--suggested");
  }

  // The hero button downloads for this system; without a match it keeps the Releases page.
  document.querySelectorAll('[data-asset="auto"]').forEach(function (link) {
    if (!os) return;
    link.setAttribute("data-asset", os);
    link.textContent = "Download for " + names[os];
  });

  // Point the download links straight at the latest release's files.
  // On any failure the links keep their Releases page hrefs.
  var patterns = {
    windows: /_x64-setup\.exe$/,
    msi: /\.msi$/,
    mac: /_aarch64\.dmg$/,
    linux: /_amd64\.AppImage$/,
    deb: /_amd64\.deb$/,
    rpm: /\.x86_64\.rpm$/,
  };

  if (!window.fetch) return;
  fetch(RELEASE_API, { headers: { Accept: "application/vnd.github+json" } })
    .then(function (r) {
      return r.ok ? r.json() : null;
    })
    .then(function (release) {
      if (!release || !Array.isArray(release.assets)) return;
      if (typeof release.tag_name === "string" && release.tag_name) {
        document.querySelectorAll("[data-latest-version]").forEach(function (el) {
          el.textContent = "Version " + release.tag_name.replace(/^v/, "");
        });
      }
      document.querySelectorAll("[data-asset]").forEach(function (link) {
        var re = patterns[link.getAttribute("data-asset")];
        if (!re) return;
        var asset = release.assets.find(function (a) {
          return a && typeof a.name === "string" && re.test(a.name);
        });
        if (asset && /^https:\/\/github\.com\//.test(asset.browser_download_url)) {
          link.href = asset.browser_download_url;
        }
      });
    })
    .catch(function () {
      // Keep the links to the Releases page.
    });
})();
