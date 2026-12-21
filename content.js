(() => {
  "use strict";

  const DEFAULT_SETTINGS = {
    enabled: true,
    threshold: 4,
    mode: "all", // "all" = 対象ショップの全商品 / "excess" = しきい値以降だけ
    whitelist: [],
    includePreviousPage: true,
    previousPageCount: 1,
    applyAllPages: false,
    showBanner: true,
  };

  const HIDDEN_CLASS = "booth-mass-filter-hidden";
  const REVEAL_CLASS = "booth-mass-filter-reveal";
  const BANNER_ID = "booth-mass-filter-banner";
  const SNAPSHOT_KEY = "booth-mass-filter:last-listing-page";
  const MAX_PREVIOUS_PAGES = 10;

  let settings = { ...DEFAULT_SETTINGS };
  let revealed = false;
  let bannerDismissed = false;
  let lastBannerState = { hiddenCount: 0, flaggedShops: [], includesPrevious: false, previousPagesUsed: 0 };
  let scanTimer = null;
  let lastSignature = "";
  let pageUrl = "";
  let previousSnapshots; // undefined = 未読込 / [] = 過去ページなし（新しい順）
  let lastCurrentSnapshot = null;

  // ---------- 純粋な判定ロジック（テスト対象） ----------

  function normalizeText(value) {
    return String(value || "").trim().toLowerCase();
  }

  // ホワイトリストの1行（サブドメイン / ショップURL / ショップ名）を比較用に正規化する
  function normalizeWhitelistEntry(entry) {
    const text = String(entry || "").trim();
    if (!text) return "";
    const urlMatch = text.match(/^(?:https?:\/\/)?([a-z0-9-]+)\.booth\.pm(?:[/?#].*)?$/i);
    if (urlMatch) return urlMatch[1].toLowerCase();
    return normalizeText(text);
  }

  function isWhitelisted(shopKey, shopName, whitelist) {
    const key = normalizeText(shopKey);
    const name = normalizeText(shopName);
    return (whitelist || []).some((entry) => {
      const normalized = normalizeWhitelistEntry(entry);
      return normalized !== "" && (normalized === key || normalized === name);
    });
  }

  // cards: [{ productId, shopKey, shopName }] を受け取り、非表示にすべき index の集合を返す。
  // 同じ商品がページ内に重複表示されていても、件数は商品IDで一意に数える。
  // previousCards（一つ前に開いた一覧ページのカード）を渡すと、その分も件数に含める。
  // 前ページと現ページに同じ商品が出ていても二重には数えない。
  function computeHiddenIndexes(cards, rawSettings, previousCards = []) {
    const threshold = Math.max(2, Math.floor(Number(rawSettings.threshold) || DEFAULT_SETTINGS.threshold));
    const mode = rawSettings.mode === "excess" ? "excess" : "all";

    const shops = new Map(); // shopKey -> { productIds:Set, previousProductIds:Set, indexes:[], shopName }
    const ensureShop = (card) => {
      if (!shops.has(card.shopKey)) {
        shops.set(card.shopKey, {
          productIds: new Set(),
          previousProductIds: new Set(),
          indexes: [],
          shopName: card.shopName || card.shopKey,
        });
      }
      return shops.get(card.shopKey);
    };

    (previousCards || []).forEach((card, index) => {
      if (!card.shopKey) return;
      const shop = ensureShop(card);
      const productId = card.productId || `previous-index:${index}`;
      shop.productIds.add(productId);
      shop.previousProductIds.add(productId);
    });

    cards.forEach((card, index) => {
      if (!card.shopKey) return;
      const shop = ensureShop(card);
      if (card.shopName) shop.shopName = card.shopName;
      shop.productIds.add(card.productId || `index:${index}`);
      shop.indexes.push(index);
    });

    const hidden = new Set();
    const flaggedShops = [];
    for (const [shopKey, shop] of shops) {
      if (shop.indexes.length === 0) continue; // 前ページにだけいたショップは対象外
      const count = shop.productIds.size;
      if (count < threshold) continue;
      if (isWhitelisted(shopKey, shop.shopName, rawSettings.whitelist)) continue;
      flaggedShops.push({
        shopKey,
        shopName: shop.shopName,
        count,
        previousCount: shop.previousProductIds.size,
      });

      if (mode === "all") {
        shop.indexes.forEach((index) => hidden.add(index));
      } else {
        // excess: 前ページ分も含め、登場順に threshold-1 件（商品ID単位）まで残し、それ以降を隠す
        const seen = new Set(shop.previousProductIds);
        for (const index of shop.indexes) {
          const productId = cards[index].productId || `index:${index}`;
          if (!seen.has(productId)) {
            seen.add(productId);
            if (seen.size < threshold) continue;
          } else if (seen.size < threshold) {
            continue;
          }
          hidden.add(index);
        }
      }
    }

    flaggedShops.sort((a, b) => b.count - a.count);
    return { hidden, flaggedShops };
  }

  // 一覧ページのスナップショット用に、カード情報を商品IDで一意化する
  function dedupeCards(cards) {
    const seen = new Set();
    const result = [];
    (cards || []).forEach((card, index) => {
      if (!card.shopKey) return;
      const productId = card.productId || `index:${index}`;
      const key = `${card.shopKey}\n${productId}`;
      if (seen.has(key)) return;
      seen.add(key);
      result.push({ productId, shopKey: card.shopKey, shopName: card.shopName || card.shopKey });
    });
    return result;
  }

  // 過去ページの連鎖から、現在ページ自身と、同じURLの古い重複を取り除く。
  // 「戻る」で前のページに戻ると、そのページ自身が連鎖の奥に残るため、
  // 先頭だけでなく全体から除かないと自分自身を過去ページとして数えてしまう
  // （件数の内訳が膨らみ、excessモードでは残すべき商品まで隠れる）。
  // 同じURLが複数ある場合は一番新しいものだけ残し、遡る枠を無駄にしない。
  function dedupeSnapshots(snapshots, currentUrl) {
    const seen = new Set();
    return (snapshots || []).filter((snapshot) => {
      if (!snapshot || snapshot.url === currentUrl || seen.has(snapshot.url)) return false;
      seen.add(snapshot.url);
      return true;
    });
  }

  // 保存済みスナップショット（最後に開いた一覧ページと、その過去ページの連鎖）から、
  // 現在のページにとっての「過去ページ」を新しい順に最大 limit 件取り出す。
  function resolvePreviousSnapshots(stored, currentUrl, limit = MAX_PREVIOUS_PAGES) {
    const chain = [];
    let node = stored;
    while (node && Array.isArray(node.cards) && chain.length < MAX_PREVIOUS_PAGES + 1) {
      chain.push({ url: node.url, cards: node.cards });
      node = node.previous;
    }
    return dedupeSnapshots(chain, currentUrl).slice(0, Math.max(0, limit));
  }

  // 現在ページと過去ページの配列から、保存用の入れ子スナップショットを作る
  function buildSnapshot(current, previousSnapshots) {
    let node = null;
    const chain = [current, ...(previousSnapshots || [])].slice(0, MAX_PREVIOUS_PAGES + 1);
    for (let i = chain.length - 1; i >= 0; i--) {
      node = { url: chain[i].url, cards: chain[i].cards, previous: node };
    }
    return node;
  }

  // BOOTHのカードではショップ名が表示用に複数回繰り返されることがある
  // （実ページで「あまとうさぎ あまとうさぎ あまとうさぎ」の形を確認）ため、
  // 同じ文字列の繰り返しになっていたら1回分に戻す
  function cleanShopName(value) {
    const text = String(value || "").trim().replace(/\s+/g, " ");
    if (!text) return "";
    const tokens = text.split(" ");
    for (let period = 1; period * 2 <= tokens.length; period++) {
      if (tokens.length % period !== 0) continue;
      const pattern = tokens.slice(0, period).join(" ");
      if (Array.from({ length: tokens.length / period }, () => pattern).join(" ") === text) {
        return pattern;
      }
    }
    for (let length = 2; length * 2 <= text.length; length++) {
      if (text.length % length !== 0) continue;
      const unit = text.slice(0, length);
      if (unit.repeat(text.length / length) === text) return unit;
    }
    return text;
  }

  // 一覧ページかどうか。タグ・キーワード検索結果は /ja/items?tags[]=... の形で
  // パスが /items で終わり、商品詳細は /ja/items/<数字ID> なので区別する
  // （2026-12-14に実ページで確認。カテゴリは /ja/browse/...）
  function isListingPath(pathname) {
    const path = String(pathname || "");
    return /\/(search|browse)(\/|$)/.test(path) || /\/items\/?$/.test(path);
  }

  // Nodeでのテスト用に公開（ブラウザでは無視される）
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      computeHiddenIndexes,
      normalizeWhitelistEntry,
      isWhitelisted,
      cleanShopName,
      isListingPath,
      dedupeCards,
      dedupeSnapshots,
      resolvePreviousSnapshots,
      buildSnapshot,
      DEFAULT_SETTINGS,
    };
    return;
  }

  // ---------- DOMからの抽出 ----------

  function shopKeyFromHref(href) {
    if (!href) return "";
    try {
      const url = new URL(href, location.href);
      const hostMatch = url.hostname.match(/^([a-z0-9-]+)\.booth\.pm$/i);
      if (hostMatch && !["www"].includes(hostMatch[1].toLowerCase())) {
        return hostMatch[1].toLowerCase();
      }
      const pathMatch = url.pathname.match(/\/shop\/([^/?#]+)/);
      if (pathMatch) return decodeURIComponent(pathMatch[1]).toLowerCase();
    } catch {
      return "";
    }
    return "";
  }

  function extractCardInfo(card) {
    const shopAnchor = card.querySelector(
      ".item-card__shop-name-anchor, .item-card__shop-info a[href], a[href*='.booth.pm']"
    );
    const shopNameElement = card.querySelector(".item-card__shop-name");
    const shopName = cleanShopName(shopNameElement?.textContent || shopAnchor?.textContent || "");

    let productId = card.getAttribute("data-product-id") || "";
    if (!productId) {
      const itemAnchor = card.querySelector("a[href*='/items/']");
      const match = itemAnchor?.href.match(/\/items\/(\d+)/);
      productId = match ? match[1] : "";
    }

    // ショップリンクのサブドメイン形式は実ページで確認済みなので主キーにする
    const shopKey =
      shopKeyFromHref(shopAnchor?.href) ||
      normalizeText(card.getAttribute("data-product-brand")) ||
      normalizeText(shopName);

    return { productId, shopKey, shopName };
  }

  function findCards() {
    const primary = Array.from(
      document.querySelectorAll("li.item-card[data-product-id], .item-card[data-product-id]")
    );
    if (primary.length > 0) return primary;

    // BOOTHのマークアップが変わった場合のフォールバック:
    // 商品リンクとショップリンクを1つずつ含む最小の要素をカードとみなす
    const candidates = Array.from(document.querySelectorAll("li, article, div")).filter((el) => {
      const itemLinks = el.querySelectorAll("a[href*='/items/']");
      if (itemLinks.length === 0) return false;
      const productIds = new Set(
        Array.from(itemLinks).map((a) => (a.href.match(/\/items\/(\d+)/) || [])[1]).filter(Boolean)
      );
      if (productIds.size !== 1) return false;
      return Array.from(el.querySelectorAll("a[href]")).some((a) => shopKeyFromHref(a.href));
    });
    return candidates.filter(
      (el) => !candidates.some((other) => other !== el && el.contains(other))
    );
  }

  function isListingPage() {
    if (settings.applyAllPages) return true;
    return isListingPath(location.pathname);
  }

  // ---------- 前ページの記憶（同一タブ内のみ） ----------

  function normalizedPageUrl() {
    return location.origin + location.pathname + location.search;
  }

  function loadPreviousSnapshots(currentUrl) {
    try {
      const raw = sessionStorage.getItem(SNAPSHOT_KEY);
      return resolvePreviousSnapshots(raw ? JSON.parse(raw) : null, currentUrl);
    } catch {
      return [];
    }
  }

  function saveCurrentSnapshot(currentUrl, infos) {
    const cards = dedupeCards(infos);
    if (cards.length === 0) return;
    lastCurrentSnapshot = { url: currentUrl, cards };
    try {
      sessionStorage.setItem(
        SNAPSHOT_KEY,
        JSON.stringify(buildSnapshot(lastCurrentSnapshot, previousSnapshots || []))
      );
    } catch {
      // sessionStorageが使えない環境では前ページ記憶なしで動作する
    }
  }

  // ---------- 表示制御 ----------

  function removeBanner() {
    document.getElementById(BANNER_ID)?.remove();
  }

  function renderBanner(hiddenCount, flaggedShops, includesPrevious = false, previousPagesUsed = 0) {
    lastBannerState = { hiddenCount, flaggedShops, includesPrevious, previousPagesUsed };
    if (!settings.showBanner || bannerDismissed || hiddenCount === 0) {
      removeBanner();
      return;
    }
    let banner = document.getElementById(BANNER_ID);
    if (!banner) {
      banner = document.createElement("div");
      banner.id = BANNER_ID;
      banner.innerHTML = `
        <div class="bmf-title"></div>
        <div class="bmf-shops"></div>
        <div class="bmf-actions">
          <button type="button" class="bmf-toggle"></button>
          <button type="button" class="bmf-close">閉じる</button>
        </div>`;
      banner.querySelector(".bmf-toggle").addEventListener("click", () => {
        revealed = !revealed;
        document.body.classList.toggle(REVEAL_CLASS, revealed);
        renderBanner(
          lastBannerState.hiddenCount,
          lastBannerState.flaggedShops,
          lastBannerState.includesPrevious,
          lastBannerState.previousPagesUsed
        );
      });
      banner.querySelector(".bmf-close").addEventListener("click", () => {
        bannerDismissed = true;
        removeBanner();
      });
      document.body.appendChild(banner);
    }
    const previousLabel = previousPagesUsed > 1 ? `過去${previousPagesUsed}ページ` : "前ページ";
    const previousNote =
      includesPrevious && flaggedShops.some((shop) => shop.previousCount > 0)
        ? `・${previousLabel}分を含む`
        : "";
    banner.querySelector(".bmf-title").textContent =
      `大量出品フィルター: ${hiddenCount}件を非表示中（${flaggedShops.length}ショップ${previousNote}）`;
    banner.querySelector(".bmf-shops").textContent = flaggedShops
      .map((shop) =>
        shop.previousCount > 0
          ? `${shop.shopName}（計${shop.count}件・${previousLabel}${shop.previousCount}件）`
          : `${shop.shopName}（${shop.count}件）`
      )
      .join(" / ");
    banner.querySelector(".bmf-toggle").textContent = revealed ? "再び非表示" : "一時表示";
  }

  function scan() {
    if (!settings.enabled || !isListingPage()) {
      document.querySelectorAll(`.${HIDDEN_CLASS}`).forEach((el) => el.classList.remove(HIDDEN_CLASS));
      document.body.classList.remove(REVEAL_CLASS);
      revealed = false;
      removeBanner();
      lastSignature = "";
      return;
    }

    const currentUrl = normalizedPageUrl();
    if (pageUrl && pageUrl !== currentUrl) {
      // ページ遷移なしにURLが変わった場合（SPA的な遷移）は直前のページを過去ページの先頭にする
      previousSnapshots = dedupeSnapshots(
        lastCurrentSnapshot
          ? [lastCurrentSnapshot, ...(previousSnapshots || [])]
          : previousSnapshots || [],
        currentUrl
      ).slice(0, MAX_PREVIOUS_PAGES);
      revealed = false;
      bannerDismissed = false;
      lastSignature = "";
    }
    pageUrl = currentUrl;
    if (previousSnapshots === undefined) {
      previousSnapshots = loadPreviousSnapshots(currentUrl);
    }

    const cards = findCards();
    const infos = cards.map(extractCardInfo);
    const previousLimit = Math.min(
      MAX_PREVIOUS_PAGES,
      Math.max(1, Math.floor(Number(settings.previousPageCount) || 1))
    );
    const usedSnapshots = settings.includePreviousPage
      ? previousSnapshots.slice(0, previousLimit)
      : [];
    const previousCards = usedSnapshots.flatMap((snapshot) => snapshot.cards);
    const { hidden, flaggedShops } = computeHiddenIndexes(infos, settings, previousCards);

    const signature = [
      currentUrl,
      settings.threshold,
      settings.mode,
      (settings.whitelist || []).join(","),
      settings.includePreviousPage ? `with-previous-${previousLimit}` : "current-only",
      previousCards.map((card) => `${card.shopKey}:${card.productId}`).join(","),
      cards.length,
      Array.from(hidden).join(","),
    ].join("|");
    if (signature === lastSignature) return;
    lastSignature = signature;

    cards.forEach((card, index) => {
      card.classList.toggle(HIDDEN_CLASS, hidden.has(index));
    });
    document.body.classList.toggle(REVEAL_CLASS, revealed);
    renderBanner(hidden.size, flaggedShops, settings.includePreviousPage, usedSnapshots.length);
    saveCurrentSnapshot(currentUrl, infos);
  }

  function scheduleScan() {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 150);
  }

  // ---------- 初期化 ----------

  chrome.storage.sync.get(DEFAULT_SETTINGS, (stored) => {
    settings = { ...DEFAULT_SETTINGS, ...stored };
    scan();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    for (const [key, change] of Object.entries(changes)) {
      settings[key] = change.newValue;
    }
    lastSignature = "";
    scan();
  });

  const observer = new MutationObserver((mutations) => {
    const relevant = mutations.some((mutation) => {
      const target = mutation.target;
      return !(target instanceof Element && target.closest(`#${BANNER_ID}`));
    });
    if (relevant) scheduleScan();
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
})();
