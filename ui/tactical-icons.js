/* MeshMaps Tactical UI — 100% Offline Inline SVG Icon Library (No external font/CDN dependencies) */
(function (global) {
  "use strict";

  var PATHS = {
    analytics: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 17v-5M12 17V7M16 17v-3"/>',
    arrow_back: '<path d="M19 12H5M12 19l-7-7 7-7"/>',
    arrow_forward: '<path d="M5 12h14M12 5l7 7-7 7"/>',
    battery_charging_full: '<rect x="7" y="4" width="10" height="17" rx="2"/><path d="M10 2h4"/><path d="M13 8l-3 5h4l-3 5"/>',
    battery_std: '<rect x="7" y="4" width="10" height="17" rx="2"/><path d="M10 2h4"/><rect x="9" y="8" width="6" height="9" fill="currentColor" stroke="none" opacity="0.7"/>',
    bluetooth_connected: '<path d="M7 7l10 10-5 5V2l5 5L7 17"/><circle cx="4" cy="12" r="1.3" fill="currentColor" stroke="none"/><circle cx="20" cy="12" r="1.3" fill="currentColor" stroke="none"/>',
    bluetooth_searching: '<path d="M7 7l10 10-5 5V2l5 5L7 17"/><path d="M19.5 8.5a5 5 0 0 1 0 7M17.2 10.6a2.3 2.3 0 0 1 0 2.8"/>',
    bolt: '<path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" fill="currentColor" stroke="none"/>',
    cell_tower: '<circle cx="12" cy="8" r="2" fill="currentColor" stroke="none"/><path d="M8.5 11.5a5 5 0 0 1 0-7M15.5 4.5a5 5 0 0 1 0 7M5.6 14.4a9 9 0 0 1 0-12.8M18.4 1.6a9 9 0 0 1 0 12.8M12 10l-4 11h8l-4-11zM9.2 17.5h5.6"/>',
    chevron_left: '<path d="M15 18l-6-6 6-6"/>',
    chevron_right: '<path d="M9 18l6-6-6-6"/>',
    close: '<path d="M18 6L6 18M6 6l12 12"/>',
    content_copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    crown: '<path d="M3 18h18l-1.5-9-4.5 4-3-6-3 6-4.5-4L3 18z"/><path d="M4 21h16"/>',
    delete_sweep: '<path d="M3 6h10M5 6l1 13h6l1-13M8 3h2M15 11h6M15 15h5M15 19h4"/>',
    directions: '<path d="M12 2l9.5 9.5a.7.7 0 0 1 0 1L12 22l-9.5-9.5a.7.7 0 0 1 0-1L12 2z"/><path d="M9 15v-3a1 1 0 0 1 1-1h5"/><path d="M13 8.5l2.5 2.5L13 13.5"/>',
    download: '<path d="M12 3v12M7 10l5 5 5-5M4 19h16"/>',
    error: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><circle cx="12" cy="16.5" r="1" fill="currentColor" stroke="none"/>',
    expand_more: '<path d="M6 9l6 6 6-6"/>',
    explore: '<circle cx="12" cy="12" r="9"/><polygon points="15.5,8.5 13.5,13.5 8.5,15.5 10.5,10.5" fill="currentColor" stroke="none"/>',
    flag: '<path d="M5 21V4h11l-1.5 4L16 12H5"/>',
    forum: '<path d="M21 6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9l4-3h12a2 2 0 0 0 2-2V6z"/><path d="M8 16v2a2 2 0 0 0 2 2h7l4 3v-9a2 2 0 0 0-2-2h-1"/>',
    hub: '<circle cx="12" cy="12" r="2.6"/><circle cx="5" cy="6" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="5" cy="18" r="2"/><circle cx="19" cy="18" r="2"/><path d="M6.7 7.4L10 10.2M17.3 7.4L14 10.2M6.7 16.6L10 13.8M17.3 16.6L14 13.8"/>',
    keyboard_arrow_down: '<path d="M6 9l6 6 6-6"/>',
    keyboard_arrow_up: '<path d="M18 15l-6-6-6 6"/>',
    lan: '<rect x="9" y="3" width="6" height="5" rx="1"/><rect x="3" y="16" width="6" height="5" rx="1"/><rect x="15" y="16" width="6" height="5" rx="1"/><path d="M12 8v4M6 12h12M6 12v4M18 12v4"/>',
    layers: '<path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 12l9 5 9-5"/><path d="M3 16l9 5 9-5"/>',
    link_off: '<path d="M9 15l6-6M14.5 6.5l1.8-1.8a3.5 3.5 0 0 1 5 5l-1.8 1.8M9.5 17.5l-1.8 1.8a3.5 3.5 0 0 1-5-5l1.8-1.8M3 3l18 18"/>',
    map: '<path d="M3 6l6-3 6 3 6-3v15l-6 3-6-3-6 3V6z"/><path d="M9 3v15M15 6v15"/>',
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    my_location: '<circle cx="12" cy="12" r="3"/><circle cx="12" cy="12" r="7"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/>',
    notifications_active: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path d="M2 8c0-2 1.2-3.8 3-4.6M22 8c0-2-1.2-3.8-3-4.6"/>',
    open_in_full: '<path d="M15 3h6v6M21 3l-7 7M9 21H3v-6M3 21l7-7"/>',
    pause: '<rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/>',
    play_arrow: '<polygon points="6,4 20,12 6,20" fill="currentColor" stroke="none"/>',
    power_settings_new: '<path d="M12 2v8M6.4 6.4a8 8 0 1 0 11.2 0"/>',
    qr_code_2: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="5.5" y="5.5" width="2" height="2" fill="currentColor" stroke="none"/><rect x="16.5" y="5.5" width="2" height="2" fill="currentColor" stroke="none"/><rect x="5.5" y="16.5" width="2" height="2" fill="currentColor" stroke="none"/><path d="M14 14h3v3h-3zM19 14h2v2M14 19h2v2M18 18h3v3"/>',
    radar: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><path d="M12 12l6.3-6.3"/>',
    ramp_right: '<path d="M11 21V9M11 4l-3 3M11 4l3 3M11 16c0-4 2.5-6 6-6h2M17 7l3 3-3 3"/>',
    reboot: '<path d="M20 12a8 8 0 1 1-8-8c2.3 0 4.4.9 6 2.5L20 8.5"/><path d="M20 3.5v5h-5"/>',
    refresh: '<path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/>',
    restart_alt: '<path d="M20 12a8 8 0 1 1-8-8c2.3 0 4.4.9 6 2.5L20 8.5"/><path d="M20 3.5v5h-5"/>',
    restore: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
    route: '<circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="6" r="2.5"/><path d="M8.5 18H13a3 3 0 0 0 0-6h-2a3 3 0 0 1 0-6h4.5"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M16.5 16.5L21 21"/>',
    send: '<path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/>',
    sports_score: '<path d="M5 21V4h13v9H5"/><path d="M9 4v9M13 4v9M5 8.5h13"/>',
    star: '<polygon points="12,3 14.9,8.8 21.3,9.7 16.6,14.2 17.8,20.6 12,17.5 6.2,20.6 7.4,14.2 2.7,9.7 9.1,8.8" fill="currentColor" stroke="none"/>',
    stop: '<rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor" stroke="none"/>',
    straight: '<path d="M12 20V4M7 9l5-5 5 5"/>',
    swap_horiz: '<path d="M17 4l4 4-4 4M21 8H7M7 20l-4-4 4-4M3 16h14"/>',
    sync: '<path d="M20 11a8 8 0 0 0-14-5L3 9M3 4v5h5M4 13a8 8 0 0 0 14 5l3-3M21 20v-5h-5"/>',
    tablet_mac: '<rect x="4" y="3" width="16" height="18" rx="2"/><circle cx="12" cy="18" r="1" fill="currentColor" stroke="none"/>',
    tag: '<path d="M4 9h16M4 15h16M10 3L8 21M16 3l-2 18"/>',
    terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l4 3-4 3M13 15h4"/>',
    terrain: '<path d="M3 19l6-10 4 6 3-4 5 8H3z"/>',
    timeline: '<path d="M3 17l5-5 4 3 6-7 3 2"/><circle cx="8" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="15" r="1.5" fill="currentColor" stroke="none"/><circle cx="18" cy="8" r="1.5" fill="currentColor" stroke="none"/>',
    tune: '<path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="2" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="2" fill="currentColor" stroke="none"/><circle cx="10" cy="18" r="2" fill="currentColor" stroke="none"/>',
    turn_right: '<path d="M7 20v-7a3 3 0 0 1 3-3h9"/><path d="M15 6l4 4-4 4"/>',
    usb: '<path d="M12 20V5M9 8l3-3 3 3M7 14l5 3M17 11l-5 3"/><circle cx="7" cy="13" r="1.6" fill="currentColor" stroke="none"/><rect x="15.5" y="9.5" width="3" height="3" fill="currentColor" stroke="none"/><circle cx="12" cy="20" r="2" fill="currentColor" stroke="none"/>',
    visibility: '<path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6z"/><circle cx="12" cy="12" r="3"/>',
    visibility_off: '<path d="M17.94 17.94A10.94 10.94 0 0 1 12 18c-6.5 0-10-6-10-6a18.5 18.5 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c6.5 0 10 6 10 6a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><path d="M2 2l20 20"/>',
    warning: '<path d="M12 3L2 20h20L12 3z"/><path d="M12 10v4"/><circle cx="12" cy="17" r="1" fill="currentColor" stroke="none"/>',
    wb_sunny: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    wifi: '<path d="M2.5 8.5a14 14 0 0 1 19 0M6 12a9 9 0 0 1 12 0M9.5 15.5a4.5 4.5 0 0 1 5 0"/><circle cx="12" cy="19" r="1.3" fill="currentColor" stroke="none"/>',
    check: '<path d="M5 13l4 4L19 7"/>',
    expand_less: '<path d="M18 15l-6-6-6 6"/>',
    radio: '<rect x="5" y="9" width="14" height="12" rx="2"/><path d="M8 9V3M16 14h.01"/><circle cx="11" cy="15" r="2.2"/>'
  };

  function mmIcon(name, sizePx, extraClass) {
    var s = Number(sizePx) || 16;
    var p = PATHS[name] || PATHS.radar;
    var cls = "mm-ico" + (extraClass ? " " + extraClass : "");
    return '<svg class="' + cls + '" width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + p + "</svg>";
  }

  function hydrate(root) {
    var scope = root && root.querySelectorAll ? root : document;
    var nodes = scope.querySelectorAll("[data-mm-ico]");
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      var name = el.getAttribute("data-mm-ico");
      var size = parseInt(el.getAttribute("data-mm-size") || "16", 10);
      var extra = el.getAttribute("data-mm-cls") || "";
      el.innerHTML = mmIcon(name, size, extra);
    }
  }

  global.MeshMapsIcons = {
    get: mmIcon,
    hydrate: hydrate,
    paths: PATHS
  };
  global.mmIcon = mmIcon;

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function () { hydrate(document); });
    } else {
      hydrate(document);
    }
  }
})(typeof window !== "undefined" ? window : globalThis);
