const DEFAULT_MENU_ITEM_ORDER = 50;

// One avatar-menu entry as a frappe.ui.Dropdown row.
//
// Rows apps contribute through `add_menu_item()` were written against the menu this one replaced,
// so its key names are still accepted alongside the component's own: `onClick` for `onclick`,
// `url` for `href`. Labels arrive untranslated here, as they always have.
function menu_row(item) {
	const row = { label: __(item.label), icon: item.icon, condition: item.condition };
	const href = item.href || item.url;
	if (href) row.href = href;
	const onclick = item.onclick || item.onClick;
	if (onclick) row.onclick = onclick;
	return row;
}

frappe.pages["desktop"].on_page_load = function (wrapper) {
	var page = frappe.ui.make_app_page({
		parent: wrapper,
		title: "Desktop",
		single_column: true,
		hide_sidebar: true,
		hide_dock: true,
	});

	// Desktop Settings -> Desktop Page picks which grid renders here. `Desktop Icons` is the
	// arrangeable icon grid; it's ~1200 lines in its own bundle (Page.load_assets only serves
	// one <page_name>.js), so load it lazily. Construct and update inside the callback --
	// on_page_show fires before this resolves on first load, so it can't do the initial render.
	if (frappe.boot.desktop_page === "Desktop Icons") {
		frappe.require("desktop_icons.bundle.js").then(() => {
			frappe.pages["desktop"].desktop_page = new frappe.ui.DesktopIconsPage(page);
			frappe.pages["desktop"].desktop_page.update();
		});
		return;
	}

	frappe.pages["desktop"].desktop_page = new DesktopPage(page);
};

frappe.pages["desktop"].on_page_show = function (wrapper) {
	// optional-chained: the lazy Desktop Icons bundle may not have resolved yet
	frappe.pages["desktop"].desktop_page?.update();
};

const FOLDER_SPRING =
	"linear(0, 0.0238, 0.0842, 0.1675, 0.2628, 0.3623, 0.4603, 0.5528, 0.6372, 0.7124, 0.7776, 0.8331, 0.8792, 0.9167, 0.9466, 0.9698, 0.9873, 1.0001, 1.009, 1.0148, 1.0181, 1.0197, 1.0199, 1.0191, 1.0177, 1.0159, 1.014, 1.012, 1.0101, 1.0083, 1.0067, 1.0053, 1.004, 1.003, 1.0021, 1.0014, 1.0009, 1.0005, 1.0002, 0.9999, 1)";

const open_folders = new Set();
frappe.router.on("change", () => open_folders.forEach((folder) => folder.reset()));

class ModuleFolder {
	constructor(tile) {
		this.tile = tile;
		this.face = tile.querySelector(".module-folder-face");
		this.card = tile.querySelector(".module-folder-card");
		this.toggle = tile.querySelector(".icon-title");
		this.caption = this.toggle.closest(".icon-caption");
		this.is_open = false;

		this.toggle.setAttribute("aria-haspopup", "dialog");
		this.toggle.setAttribute("aria-expanded", "false");
		const toggles = [...tile.querySelectorAll(".icon-link, .icon-title")];
		for (const button of toggles) {
			button.addEventListener("click", (e) => {
				const quick = e.detail === 0;
				this.is_open ? this.close(true, quick) : this.open(quick);
			});
		}
		tile.addEventListener("focusout", (e) => {
			if (!tile.contains(e.relatedTarget)) this.close(false);
		});
		this.card
			.querySelectorAll(".module-folder-app")
			.forEach((app) => app.addEventListener("click", () => this.reset()));
		this.card.querySelectorAll("img").forEach((img) => img.decode?.().catch(() => {}));

		this.card.addEventListener("pointermove", (e) => {
			if (e.movementX || e.movementY) tile.classList.add("is-hover-ready");
		});

		this.on_keydown = (e) => {
			if (e.key !== "Escape") return;
			e.preventDefault();
			e.stopPropagation();
			this.close(true, true);
		};
		this.on_pointerdown = (e) => {
			if (this.card.contains(e.target) || toggles.some((button) => button.contains(e.target))) return;
			this.close(false);
		};
	}

	open(quick = false) {
		this.is_open = true;
		this.tile.classList.remove("is-hover-ready");
		this.keep_on_screen();
		this.set_state();
		open_folders.add(this);
		document.addEventListener("keydown", this.on_keydown, true);
		document.addEventListener("pointerdown", this.on_pointerdown);
		this.card.querySelector(".module-folder-app")?.focus({ preventScroll: true });
		this.caption.classList.add("invisible");
		this.fly(false, quick);
	}

	keep_on_screen() {
		const gutter = 16;
		const style = this.card.style;
		style.removeProperty("--folder-shift-x");
		style.removeProperty("--folder-shift-y");
		const r = this.card.getBoundingClientRect();
		const right = document.documentElement.clientWidth - gutter;
		const x = Math.max(gutter - r.left, 0) - Math.max(r.right - right, 0);
		const y = Math.max(this.tile.parentElement.getBoundingClientRect().top - r.top, 0);
		if (x) style.setProperty("--folder-shift-x", `${x}px`);
		if (y) style.setProperty("--folder-shift-y", `${y}px`);
	}

	close(refocus = true, quick = false) {
		if (!this.is_open) return;
		this.is_open = false;
		this.caption.classList.remove("invisible");
		if (refocus) this.toggle.focus({ preventScroll: true });
		this.set_state();
		this.remove_listeners();
		this.fly(true, quick);
	}

	reset() {
		this.is_open = false;
		this.caption.classList.remove("invisible");
		this.remove_listeners();
		this.card.getAnimations({ subtree: true }).forEach((a) => a.cancel());
		this.tile.classList.remove("is-open", "is-flying");
		this.set_state();
	}

	remove_listeners() {
		open_folders.delete(this);
		document.removeEventListener("keydown", this.on_keydown, true);
		document.removeEventListener("pointerdown", this.on_pointerdown);
	}

	set_state() {
		this.tile.classList.toggle("is-open", this.is_open);
		this.toggle.setAttribute("aria-expanded", String(this.is_open));
		this.card.toggleAttribute("inert", !this.is_open);
		this.card.setAttribute("aria-hidden", String(!this.is_open));
	}

	fly(closing, quick = false) {
		const card = this.card;
		const tile = this.tile;
		const current = new Map();
		card.getAnimations({ subtree: true }).forEach((a) => {
			const el = a.effect.target;
			const style = getComputedStyle(el);
			const values = current.get(el) || {};
			for (const frame of a.effect.getKeyframes()) {
				for (const prop of Object.keys(frame)) {
					if (!["offset", "computedOffset", "easing", "composite"].includes(prop)) {
						values[prop] = style[prop];
					}
				}
			}
			current.set(el, values);
			a.cancel();
		});
		const animations = [];
		const animate = (el, frames, options) => {
			frames = (closing ? [...frames].reverse() : frames).map((f) => ({ ...f }));
			Object.assign(frames[0], current.get(el));
			animations.push(el.animate(frames, options));
		};
		const finish = () => {
			tile.classList.remove("is-flying");
			if (closing) card.getAnimations({ subtree: true }).forEach((a) => a.cancel());
		};
		tile.classList.add("is-flying");
		const fill = closing ? "forwards" : "backwards";

		if (quick || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
			animate(card, [{ opacity: 0 }, { opacity: 1 }], {
				duration: 150,
				easing: "ease-out",
				fill,
			});
		} else {
			const has_spring = CSS.supports("animation-timing-function", "linear(0, 1)");
			const duration = closing ? 260 : has_spring ? 620 : 420;
			const easing = closing
				? "cubic-bezier(.77, 0, .175, 1)"
				: has_spring
				? FOLDER_SPRING
				: "cubic-bezier(.32, .72, 0, 1)";

			const c = card.getBoundingClientRect();
			const f = this.face.getBoundingClientRect();
			const bg = card.querySelector(".module-folder-bg");
			animate(
				bg,
				[
					{
						clipPath: `inset(${f.top - c.top}px ${c.right - f.right}px ${
							c.bottom - f.bottom
						}px ${f.left - c.left}px round ${
							getComputedStyle(this.face).borderTopLeftRadius
						})`,
						backgroundColor: getComputedStyle(this.face).backgroundColor,
					},
					{
						clipPath: `inset(0px round ${getComputedStyle(bg).borderTopLeftRadius})`,
						backgroundColor: getComputedStyle(bg).backgroundColor,
					},
				],
				{ duration, easing, fill }
			);
			animate(
				card.querySelector(".module-folder-shadow"),
				[
					{
						transform: `translate(${f.left - c.left}px, ${f.top - c.top}px) scale(${
							f.width / c.width
						}, ${f.height / c.height})`,
						opacity: 0,
					},
					{ transform: "none", opacity: 1 },
				],
				{ duration, easing, fill }
			);

			card.querySelectorAll(".module-folder-logo").forEach((logo, i) => {
				const r = logo.getBoundingClientRect();
				const mini = this.face.querySelector(
					`[data-folder-item="${logo.dataset.folderItem}"]`
				);
				const m = mini
					? mini.getBoundingClientRect()
					: { left: f.left + f.width / 2, top: f.top + f.height / 2, width: 0 };
				const from = {
					transform: `translate(${m.left - r.left}px, ${m.top - r.top}px) scale(${
						m.width / r.width
					})`,
					opacity: mini ? 1 : 0,
				};
				animate(logo, [from, { transform: "none", opacity: 1 }], {
					duration,
					easing,
					delay: closing ? 0 : i * 40,
					fill,
				});
			});

			card.querySelectorAll("[data-folder-fade]").forEach((text) =>
				animate(text, [{ opacity: 0 }, { opacity: 1 }], {
					duration: closing ? 120 : 220,
					delay: closing ? 0 : 180,
					easing: "ease-out",
					fill: "both",
				})
			);
		}

		Promise.all(animations.map((a) => a.finished)).then(finish, () => {});
	}
}

class DesktopPage {
	constructor(page) {
		this.page = page;
		this.desktop_menu_items = [];
		// Set up the awesomebar + Ctrl+K shortcut only once for the lifetime of the
		// desktop page. `make()` re-renders on every `on_page_show`, but the click
		// handler is delegated on `document` and the search modal is reused, so
		// re-running setup would stack another modal + handler and open duplicate
		// dialogs on Ctrl+K. Keep this flag out of `make()` so it survives navigation.
		this.awesomebar_setup = false;
	}
	update() {
		this.make();
	}
	make() {
		this.page.page_head.hide();
		$(this.page.body).empty();
		$(frappe.render_template("desktop")).appendTo(this.page.body);
		this.render();
		this.setup_cloud_settings();
	}

	setup_cloud_settings() {
		const $button = $(".desktop-cloud-settings");
		const settings = frappe.boot.cloud_settings;
		// The UI is hosted by pilot; without its URL there's nothing to open.
		if (!settings?.enabled || !settings.bundle?.js) {
			$button.addClass("hidden");
			return;
		}

		$button.removeClass("hidden");

		// Warm the cache on hover so the first click feels instant.
		$button.off("mouseenter.cloud-settings").on("mouseenter.cloud-settings", () => {
			this.prefetch_cloud_settings(settings.bundle);
		});

		$button.off("click.cloud-settings").on("click.cloud-settings", () => {
			this.open_cloud_settings(settings);
		});
	}

	// Warm the module only; a pilot without it then warms the classic script instead.
	prefetch_cloud_settings(bundle) {
		if (this._cloud_settings_prefetched) return;
		this._cloud_settings_prefetched = true;

		if (!bundle.module) {
			this.preload_cloud_settings("prefetch", bundle.js);
			return;
		}
		const link = this.preload_cloud_settings("modulepreload", bundle.module);
		link.onerror = () => this.preload_cloud_settings("prefetch", bundle.js);
	}

	preload_cloud_settings(rel, url) {
		const link = document.createElement("link");
		link.rel = rel;
		link.href = this.cloud_settings_url(url);
		link.dataset.cloudSettingsBundle = "1";
		document.head.appendChild(link);
		return link;
	}

	async open_cloud_settings(settings) {
		let runtime;
		try {
			runtime = await this.load_cloud_settings(settings.bundle);
		} catch (error) {
			// Pilot may be unreachable or the origin blocked; let the user retry.
			console.error("Cloud settings failed to load", error); // eslint-disable-line no-console
			frappe.show_alert({
				message: __("Couldn't open Cloud settings. Please try again."),
				indicator: "red",
			});
			return;
		}
		runtime.mount(settings);
	}

	// Load pilot's UI once. The ES runtime loads each panel on first use. A pilot that
	// predates it, or sends no CORS header, still serves the classic script. A failed
	// load clears the cache and busts the URLs so a later click can retry.
	load_cloud_settings(bundle) {
		this._cloud_settings_loaded ??= this.import_cloud_settings_module(bundle)
			.catch((error) => {
				console.warn("Cloud settings module failed, loading the script", error); // eslint-disable-line no-console
				return this.load_cloud_settings_script(bundle);
			})
			.catch((error) => {
				this.invalidate_cloud_settings();
				throw error;
			});
		return this._cloud_settings_loaded;
	}

	async import_cloud_settings_module(bundle) {
		if (!bundle.module) throw new Error("Pilot serves no Cloud Settings module");

		const module = await import(this.cloud_settings_url(bundle.module));
		if (typeof module.mountCloudSettings !== "function") {
			throw new Error(`${bundle.module} exports no mountCloudSettings`);
		}
		return { mount: (settings) => module.mountCloudSettings(settings, {}) };
	}

	// The classic script is an IIFE, so no CORS is involved. It carries its own styles
	// (the dialog renders in a shadow root), so there is no stylesheet to link.
	load_cloud_settings_script(bundle) {
		const src = this.cloud_settings_url(bundle.js);
		return new Promise((resolve, reject) => {
			const script = document.createElement("script");
			script.src = src;
			script.dataset.cloudSettingsBundle = "1";
			script.onload = resolve;
			script.onerror = () => reject(new Error(`Failed to load ${src}`));
			document.head.appendChild(script);
		}).then(() => {
			// A 200 that never registers show() must not stick.
			if (typeof frappe.cloudSettings?.show !== "function") {
				throw new Error(`${src} did not register Cloud settings`);
			}
			return { mount: (settings) => frappe.cloudSettings.show(settings) };
		});
	}

	invalidate_cloud_settings() {
		this._cloud_settings_loaded = null;
		this._cloud_settings_prefetched = false;
		this._cloud_settings_cache_bust = Date.now();
		// Drop any partial global left by an API-less evaluation so a retry can
		// re-register cleanly.
		delete frappe.cloudSettings;
		document.querySelectorAll("[data-cloud-settings-bundle]").forEach((el) => el.remove());
	}

	cloud_settings_url(url) {
		if (!this._cloud_settings_cache_bust) return url;
		const sep = url.includes("?") ? "&" : "?";
		return `${url}${sep}_=${this._cloud_settings_cache_bust}`;
	}

	render() {
		this.wrapper = this.page.body.find(".desktop-container");
		this.render_app_icons();
		this.setup();
	}
	render_app_icons() {
		// One icon per app that opts in through the `add_to_apps_screen` hook, plus each Studio
		// App with a published page, in `get_apps_screen_apps` order.
		// The destination is the landing ladder (see app_landing_route).
		//
		// An app that resolves to none of the three keeps its icon. It used to be filtered out,
		// which was tolerable while every app's rail was every module it owned. Now that a rail
		// is exactly the record an app ships, a dock-less app would have had no rail and no icon,
		// so no way in at all. The icon leads to the desk's root, which is somewhere rather than
		// nowhere.
		const apps = frappe.utils.get_apps_screen_apps().map((app) => ({
			...app,
			route: frappe.app.sidebar?.app_landing_route(app) || "/desk",
		}));

		const $container = $(`<div class="icons-container"></div>`).appendTo(this.wrapper);
		const columns = frappe.is_mobile() ? 3 : null;
		const $grid = $(
			`<div class="icons" style="display: grid;${
				columns ? ` grid-template-columns: repeat(${columns}, 1fr);` : ""
			}"></div>`
		).appendTo($container);

		apps.forEach((app) => {
			if (app.app_name === "frappe" && this.add_framework_folder($grid, app)) return;

			const icon_data = {
				label: app.app_title,
				logo_url: app.app_logo_url,
				// A route into the desk for an app whose own UI isn't the desk, declared as
				// `desk_route` on its `add_to_apps_screen` hook. Empty for a desk-native app,
				// which renders no subtitle.
				desk_route: app.desk_route,
			};
			this.add_icon($grid, icon_data, app.route);
		});

		$('[data-toggle="tooltip"]').tooltip({ placement: "bottom" });
	}
	add_framework_folder($grid, app) {
		if (!frappe.model.can_read("Flow Session")) return false;

		const shortcuts = [
			{ title: app.app_title, logo: app.app_logo_url, route: app.route },
			{ title: "Flow", logo: "/assets/frappe/images/flow.png", route: "/flow" },
		];
		const $tile = $(frappe.render_template("framework_app_icon", { app, shortcuts }));
		$grid.append($tile);
		new ModuleFolder($tile[0]);
		return true;
	}
	add_icon($grid, icon_data, route) {
		const $icon = $(frappe.render_template("desktop_icon", { icon: icon_data }));
		// The tile is a <div> so the "Open in Desk" subtitle can be its own link; the logo and
		// the title are the two anchors that lead to the app itself.
		const $app_links = $icon.find(".icon-link, .icon-title");
		if (route.startsWith("http")) {
			$app_links.attr("target", "_blank");
		}
		$app_links.attr("href", route);
		$grid.append($icon);
	}
	setup() {
		$(document).trigger("desktop_screen", { desktop: this });
		this.setup_avatar();
		this.setup_notifications();
		this.setup_cloud_settings();
		this.setup_navbar();
		this.setup_awesomebar();
		this.handle_route_change();
	}
	setup_notifications() {
		this.notifications = new frappe.ui.Notifications({
			wrapper: $(".desktop-notifications"),
			popover: true,
		});
	}
	setup_avatar() {
		$(".desktop-avatar").html(frappe.avatar(frappe.session.user, "avatar-medium"));
		let is_dark = document.documentElement.getAttribute("data-theme") === "dark";
		let menu_items = [
			{
				icon: "settings",
				label: "My Settings",
				onclick: () => frappe.ui.open_user_settings(),
				order: 10,
			},
			{
				icon: is_dark ? "sun" : "moon",
				label: "Toggle Theme",
				onclick: function () {
					new frappe.ui.ThemeSwitcher().show();
				},
				order: 20,
			},
			{
				icon: "info",
				label: "About",
				onclick: function () {
					return frappe.ui.toolbar.show_about();
				},
				order: 30,
			},
			{
				icon: "life-buoy",
				label: "Frappe Support",
				onclick: function () {
					window.open("https://support.frappe.io/help", "_blank");
				},
				order: 40,
			},
		];
		// sort() is stable, so items sharing an `order` keep the order they were added in.
		menu_items = [...menu_items, ...this.desktop_menu_items].sort(
			(a, b) => (a.order ?? DEFAULT_MENU_ITEM_ORDER) - (b.order ?? DEFAULT_MENU_ITEM_ORDER)
		);
		// Logout is appended after sorting so it stays last whatever `order` apps pass in.
		menu_items.push({
			icon: "log-out",
			label: "Logout",
			onclick: function () {
				frappe.app.logout();
			},
		});
		new frappe.ui.Dropdown({
			trigger: $(".desktop-avatar"),
			// The avatar sits at the end of the header, so the menu hangs back under it.
			// "end" is the logical edge, which the component mirrors under RTL.
			align: "end",
			options: menu_items.map(menu_row),
		});
	}
	// `item.order` is optional; lower sorts higher up the menu. Built-ins occupy
	// 10-40, so omitting it drops the item below them (see DEFAULT_MENU_ITEM_ORDER).
	// Logout is always last and can't be displaced.
	add_menu_item(item) {
		if (this.desktop_menu_items.find((i) => i.label === item.label)) return;
		this.desktop_menu_items.push(item);
	}
	setup_navbar() {
		$(".sticky-top > .navbar").hide();
	}
	setup_awesomebar() {
		if (!frappe.is_mobile()) {
			$(".search-widget-shortcut").html("Ctrl+K");
			if (frappe.utils.is_mac()) {
				$(".search-widget-shortcut").html("⌘K");
			}
		}
		if (this.awesomebar_setup) return;
		this.awesomebar_setup = true;

		if (frappe.boot.desk_settings.search_bar) {
			let awesome_bar = new frappe.search.AwesomeBar();
			awesome_bar.setup(".search-widget-wrapper #search-widget-button");

			frappe.ui.keys.add_shortcut({
				shortcut: "ctrl+k",
				action: function (e) {
					$(".search-widget-wrapper #search-widget-button").click();
					e.preventDefault();
					return false;
				},
				description: __("Toggle Awesomebar"),
				ignore_inputs: true,
			});
		}
	}
	handle_route_change() {
		// setup() runs on every render, but one listener is enough
		if (this.route_change_bound) return;
		this.route_change_bound = true;
		const me = this;
		frappe.router.on("change", function () {
			if (frappe.get_route()[0] == "desktop" || frappe.get_route()[0] == "") {
				me.setup_navbar();
			} else {
				$(".navbar").show();
			}
		});
	}
}

// The Desktop Icons grid in desktop_icons.bundle.js extends this page, so both modes share it.
frappe.ui.DesktopPage = DesktopPage;
