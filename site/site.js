// Small enhancements; the page works without them.
(function () {
  // Show a placeholder where a screenshot hasn't been added yet.
  document.querySelectorAll(".shot img").forEach(function (img) {
    function swap() {
      var box = document.createElement("div");
      box.className = "shot__placeholder";
      box.setAttribute("role", "img");
      box.setAttribute("aria-label", img.alt);
      box.textContent = img.alt;
      img.replaceWith(box);
    }
    if (img.complete && img.naturalWidth === 0) swap();
    else img.addEventListener("error", swap);
  });

  // Highlight the download for this visitor's system.
  var ua = navigator.userAgent;
  var os = /Windows/i.test(ua) ? "windows" : /Mac OS X|Macintosh/i.test(ua) ? "mac" : /Linux/i.test(ua) && !/Android/i.test(ua) ? "linux" : null;
  if (os) {
    var suggested = document.querySelector('.download[data-asset="' + os + '"]');
    if (suggested) suggested.classList.add("download--suggested");
  }

  // Point the download buttons straight at the latest release's files.
  var patterns = {
    windows: /_x64-setup\.exe$/,
    msi: /_x64_en-US\.msi$/,
    mac: /_aarch64\.dmg$/,
    linux: /_amd64\.AppImage$/,
    deb: /_amd64\.deb$/,
    rpm: /\.x86_64\.rpm$/,
  };
  fetch("https://api.github.com/repos/kdcllc/fin-app/releases/latest", {
    headers: { Accept: "application/vnd.github+json" },
  })
    .then(function (r) {
      return r.ok ? r.json() : null;
    })
    .then(function (release) {
      if (!release || !Array.isArray(release.assets)) return;
      document.querySelectorAll("[data-latest-version]").forEach(function (el) {
        el.textContent = "Version " + String(release.tag_name).replace(/^v/, "");
      });
      document.querySelectorAll("[data-asset]").forEach(function (link) {
        var re = patterns[link.getAttribute("data-asset")];
        var asset = release.assets.find(function (a) {
          return re && re.test(a.name);
        });
        if (asset) link.href = asset.browser_download_url;
      });
    })
    .catch(function () {
      // Keep the links to the Releases page.
    });
})();
