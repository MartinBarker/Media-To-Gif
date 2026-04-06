const puppeteer = require('puppeteer');
const readline = require('readline');
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });

// Parse command-line arguments
const REVERSE_FLAG = process.argv.includes('--reverse');
const positionalArgs = process.argv.slice(2).filter(a => !a.startsWith('--'));
if (positionalArgs.length < 3) {
  console.error('Usage: node index.js [--reverse] <movie_info.json> <gifs_metadata.json> <gifs_output_dir>');
  process.exit(1);
}

const movieInfoPath = path.resolve(positionalArgs[0]);
const metadataJsonPath = path.resolve(positionalArgs[1]);
const FOLDER_GIF_DIR = path.resolve(positionalArgs[2]);

// Load movie info for tags, cast, and collection name
const movieInfo = JSON.parse(fs.readFileSync(movieInfoPath, 'utf8'));
const essentialTags = Array.isArray(movieInfo['essential tags']) ? movieInfo['essential tags'] : [];
const movieTags = Array.isArray(movieInfo.tags) ? movieInfo.tags : (typeof movieInfo.tags === 'string' && movieInfo.tags.trim() ? movieInfo.tags.split(',').map(t => t.trim()) : []);
const castTags = Array.isArray(movieInfo.cast) ? movieInfo.cast : [];
const movieYear = movieInfo.release_date ? movieInfo.release_date.slice(0, 4) : '';
const collectionName = movieInfo.collection || `${movieInfo.title} ${movieYear}`.trim();

console.log(`Movie:      ${movieInfo.title} (${movieYear})`);
console.log(`Collection: ${collectionName}`);
console.log(`Essential:  ${essentialTags.join(', ')}`);
console.log(`Tags:       ${movieTags.join(', ')}`);
console.log(`Cast:       ${castTags.join(', ')}`);
console.log(`Metadata:   ${metadataJsonPath}`);
console.log(`GIFs dir:   ${FOLDER_GIF_DIR}`);
console.log(`Reverse:    ${REVERSE_FLAG}`);

const USERNAME = process.env.GIPHY_USERNAME || process.env.username || process.env.USERNAME || process.env.email || process.env.EMAIL;
const PASSWORD = process.env.GIPHY_PASSWORD || process.env.pword || process.env.PWORD || process.env.password || process.env.PASSWORD;
const LOGIN_URL = 'https://giphy.com/login';
const UPLOAD_URL = 'https://giphy.com/upload';
const UPLOAD_BATCH_SIZE = 100;

// Create readline interface for user input
const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout
});

// Helper function to wait for Enter key
function waitForEnter(prompt) {
  return new Promise((resolve) => {
    console.log(prompt);
    rl.once('line', () => {
      resolve();
    });
  });
}

// Helper function to extract quote from filename
function extractQuoteFromFilename(filename) {
  // Pattern: Quote[...] in filename
  // Handle both Quote[...] and Quote[] (empty quotes)
  const quoteMatch = filename.match(/Quote\[(.*?)\]/);
  if (quoteMatch && quoteMatch[1] && quoteMatch[1].trim() !== '') {
    let quote = quoteMatch[1].trim();
    // Handle escaped quotes (like I'\''d becomes I'd)
    quote = quote.replace(/\\'/g, "'");
    return quote;
  }
  return null;
}

// Recursively collect all GIF files from a directory and its subdirectories
function getAllGifFiles(dir) {
  let results = [];
  const items = fs.readdirSync(dir, { withFileTypes: true });
  for (const item of items) {
    const fullPath = path.join(dir, item.name);
    if (item.isDirectory()) {
      results = results.concat(getAllGifFiles(fullPath));
    } else if (item.name.toLowerCase().endsWith('.gif')) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

// Sanitize a quote for tagging: remove punctuation (esp. commas), keep full length
function sanitizeQuoteTag(str) {
  if (!str) return '';
  const cleaned = str
    .toLowerCase()
    // remove punctuation except ! and ?
    .replace(/[^\w\s!?]/g, '')
    // explicitly drop commas and periods if any remain
    .replace(/[.,]/g, '')
    .replace(/\s+/g, ' ')    // normalize spaces
    .trim();
  return cleaned;
}

// Helper to safely build an XPath literal from arbitrary text
function toXPathLiteral(str) {
  if (!str.includes("'")) {
    return `'${str}'`;
  }
  return `concat('${str.split("'").join("', \"'\", '")}')`;
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Find the scrollable collection container on the upload page.
// Looks for the "Choose a Collection" header and navigates to the
// ScrollableContainer sibling.
// ---------------------------------------------------------------------------
async function getCollectionScrollContainer(page) {
  const handle = await page.evaluateHandle(() => {
    // Primary: find by "Choose a Collection" header text
    for (const el of document.querySelectorAll('div[class*="HeaderTitle"]')) {
      if ((el.textContent || '').includes('Choose a Collection')) {
        const cabinet = el.closest('div[class*="CabinetContainer"]');
        if (cabinet) {
          const sc = cabinet.querySelector('div[class*="ScrollableContainer"]');
          if (sc) return sc;
        }
      }
    }
    // Fallback: any ScrollableContainer that has collection items inside
    for (const sc of document.querySelectorAll('div[class*="ScrollableContainer"]')) {
      if (sc.querySelector('[data-tid="collection-create-collection__button"]')) return sc;
    }
    return null;
  });
  const valid = await page.evaluate(el => el instanceof HTMLElement, handle);
  return valid ? handle : null;
}

// ---------------------------------------------------------------------------
// Find a collection by name inside the scrollable panel.
// Scrolls through the list to find items not yet visible.
// Returns the clickable div[role="button"] handle, or null.
// ---------------------------------------------------------------------------
async function findCollectionByName(page, collectionName) {
  // Normalize: lowercase, strip hyphens/punctuation, collapse spaces
  const normalize = s => s.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
  const nameNorm = normalize(collectionName);

  const scrollContainer = await getCollectionScrollContainer(page);
  if (!scrollContainer) {
    console.log('  Could not find scrollable collection container.');
    return null;
  }

  // Reset scroll to top before searching
  await page.evaluate(el => { el.scrollTop = 0; }, scrollContainer);
  await page.waitForTimeout(300);

  const maxScrollAttempts = 20;
  for (let i = 0; i < maxScrollAttempts; i++) {
    // Search all <a> tags inside collection items for a normalized name match
    const match = await page.evaluateHandle((container, nameNorm) => {
      const norm = s => s.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
      for (const a of container.querySelectorAll('div[class*="ItemText"] a')) {
        if (norm((a.textContent || '').trim()) === nameNorm) {
          // Return the div[role="button"] ancestor — that's the clickable element
          const roleBtn = a.closest('div[role="button"]');
          if (roleBtn) return roleBtn;
          // Fallback to the Item div
          const itemDiv = a.closest('div[class*="Item-sc"]');
          if (itemDiv) return itemDiv;
        }
      }
      return null;
    }, scrollContainer, nameNorm);

    const found = await page.evaluate(el => el instanceof HTMLElement, match);
    if (found) {
      console.log(`  Found collection "${collectionName}" in list.`);
      return match;
    }

    // Check if we've scrolled to the bottom
    const atBottom = await page.evaluate(el =>
      el.scrollTop + el.clientHeight >= el.scrollHeight - 5
    , scrollContainer);
    if (atBottom) break;

    await page.evaluate(el => { el.scrollTop += 200; }, scrollContainer);
    await page.waitForTimeout(300);
  }

  return null;
}

// ---------------------------------------------------------------------------
// Click a collection item (the div[role="button"] returned by findCollectionByName).
// Clicks the <img> inside the item since that's the primary click target Giphy
// expects, avoiding the <a> which would open a new tab.
// ---------------------------------------------------------------------------
async function clickCollectionItem(page, itemHandle) {
  await page.evaluate(el => el.scrollIntoView({ behavior: 'smooth', block: 'center' }), itemHandle);
  await page.waitForTimeout(300);

  // Click the <img> inside the item — this is what Giphy registers as a selection click.
  // Clicking the <a> would open a new tab, clicking the outer div may not register.
  const clicked = await page.evaluate(el => {
    const img = el.querySelector('img[class*="ItemGif"]');
    if (img) { img.click(); return true; }
    el.click();
    return false;
  }, itemHandle);

  if (clicked) {
    console.log('  Clicked collection image to select.');
  } else {
    console.log('  Clicked collection item div (img not found).');
  }
  await page.waitForTimeout(1000);
}

// ---------------------------------------------------------------------------
// Select a collection by name. If it doesn't exist, create it first.
// Returns true if the collection was selected.
// ---------------------------------------------------------------------------
async function selectOrCreateCollection(page, collectionName) {
  console.log(`  Looking for collection: ${collectionName}`);

  // Expand "Choose a Collection" panel if collapsed (click the header/arrow area)
  const panelToggle = await page.evaluateHandle(() => {
    // Look for the arrow icon near "Choose a Collection"
    for (const el of document.querySelectorAll('div[class*="HeaderTitle"]')) {
      if ((el.textContent || '').includes('Choose a Collection')) {
        // The clickable toggle is the parent Container that holds the title + arrow
        const toggle = el.closest('div[class*="Container-sc-fj2r69"]');
        return toggle || el;
      }
    }
    return null;
  });
  const toggleValid = await page.evaluate(el => el instanceof HTMLElement, panelToggle);
  if (toggleValid) {
    // Check if panel is collapsed by looking for the navigatedown arrow (collapsed) vs navigateup (expanded)
    const isCollapsed = await page.evaluate(el => {
      const container = el.closest('div[class*="CabinetContainer"]') || el.parentElement;
      return !!container.querySelector('span.ss-navigatedown');
    }, panelToggle);
    if (isCollapsed) {
      await panelToggle.click();
      await page.waitForTimeout(800);
      console.log('  Expanded collection panel.');
    }
  }

  // Try to find and click the collection
  let item = await findCollectionByName(page, collectionName);
  if (item) {
    await clickCollectionItem(page, item);
    console.log('  Collection selected: ' + collectionName);
    return true;
  }

  // Not found — create it
  console.log('  Collection not found. Creating new collection...');

  // Find the "New Collection" item by its text in the collection list
  const clickedNewCollection = await page.evaluate(() => {
    // Method 1: find by ItemText containing "New Collection"
    const items = document.querySelectorAll('div[class*="ItemText"]');
    for (const item of items) {
      if (item.textContent.trim().toLowerCase() === 'new collection') {
        const parent = item.closest('div[class*="Item-sc"]') || item.closest('div[role="button"]');
        const target = parent || item;
        const img = target.querySelector('img[class*="ItemGif"]');
        if (img) { img.click(); return 'img'; }
        target.click();
        return 'parent';
      }
    }
    // Method 2: data-tid selector
    const btn = document.querySelector('[data-tid="collection-create-collection__button"]');
    if (btn) {
      const img = btn.querySelector('img');
      if (img) { img.click(); return 'data-tid-img'; }
      btn.click();
      return 'data-tid';
    }
    // Method 3: look for NewCollectionHeader container
    const header = document.querySelector('div[class*="NewCollectionHeader"]');
    if (header) {
      header.click();
      return 'header';
    }
    return null;
  });

  if (!clickedNewCollection) {
    console.log('  WARN: New Collection button not found.');
    return false;
  }
  console.log(`  Clicked New Collection item (method: ${clickedNewCollection}).`);
  await page.waitForTimeout(2000);

  // Wait for the New Collection form with name input
  console.log('  Waiting for New Collection form...');
  const nameInput = await page.waitForSelector(
    'input[placeholder="Collection Name"], input[class*="NameField"]',
    { visible: true, timeout: 10000 }
  ).catch(() => null);
  if (!nameInput) {
    console.log('  WARN: New Collection name input not found.');
    return false;
  }

  // Clear the input and type the collection name using React-compatible method
  console.log('  Typing collection name: ' + collectionName);
  await nameInput.click({ clickCount: 3 });
  await page.waitForTimeout(300);
  // Use execCommand to trigger React's onChange properly
  await page.evaluate((el, val) => {
    el.focus();
    el.value = '';
    el.dispatchEvent(new Event('input', { bubbles: true }));
    document.execCommand('selectAll', false, null);
    document.execCommand('insertText', false, val);
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, nameInput, collectionName);
  await page.waitForTimeout(1000);

  // Click "Create Collection" button — try multiple methods
  console.log('  Looking for Create Collection button...');
  const clicked = await page.evaluate(() => {
    // Method 1: button with SaveButton in class
    const saveBtn = document.querySelector('button[class*="SaveButton"]');
    if (saveBtn) {
      console.log('Found SaveButton');
      saveBtn.click();
      return 'SaveButton-class';
    }
    // Method 2: any button whose text is "Create Collection"
    const allButtons = document.querySelectorAll('button');
    for (const btn of allButtons) {
      if (btn.textContent.trim().toLowerCase().includes('create collection')) {
        btn.click();
        return 'text-match';
      }
    }
    // Method 3: button inside Container-sc-1l7269r (the button wrapper from the HTML)
    const wrapper = document.querySelector('div[class*="Container-sc-1l7269r"]');
    if (wrapper) {
      const btn = wrapper.querySelector('button');
      if (btn) {
        btn.click();
        return 'wrapper-button';
      }
    }
    return null;
  });

  if (clicked) {
    console.log(`  Clicked Create Collection button (method: ${clicked}).`);
  } else {
    console.log('  WARN: Create Collection button not found, trying Enter key...');
    await page.keyboard.press('Enter');
  }

  // Wait for collection to be created and panel to return to list
  console.log('  Waiting for collection to be created...');
  await page.waitForTimeout(4000);

  // Verify the "New Collection" form is gone (meaning creation succeeded)
  const formStillOpen = await page.$('input[placeholder="Collection Name"], input[class*="NameField"]');
  if (formStillOpen) {
    console.log('  Form still open — retrying Create Collection click...');
    // Try clicking the button again with a direct DOM click
    await page.evaluate(() => {
      const btns = document.querySelectorAll('button');
      for (const btn of btns) {
        if (btn.textContent.trim().toLowerCase().includes('create collection')) {
          btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          return;
        }
      }
      // Try SaveButton
      const sb = document.querySelector('button[class*="SaveButton"]');
      if (sb) sb.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await page.waitForTimeout(4000);
  }

  // Newly created collection is auto-selected by Giphy — no need to click it
  console.log('  Collection created (auto-selected by Giphy): ' + collectionName);
  return true;
}

// ---------------------------------------------------------------------------
// Verify that a collection is currently selected on the upload page.
// Looks for "Adding to <name>" text anywhere on the page, or checks if
// any collection item has a selected/active visual state (quantity box visible).
// Returns true if a collection appears to be selected.
// ---------------------------------------------------------------------------
async function verifyCollectionSelected(page, collectionName) {
  const norm = s => s.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
  const nameNorm = norm(collectionName);

  const verified = await page.evaluate((nameNorm) => {
    const norm = s => s.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();

    // Check 1: Look for "Adding to <collection>" text anywhere
    const allText = document.body.innerText || '';
    if (/adding to/i.test(allText)) return 'adding-to-text';

    // Check 2: Look for an item with a quantity box (means it's selected/active)
    for (const a of document.querySelectorAll('div[class*="ItemText"] a')) {
      if (norm((a.textContent || '').trim()) === nameNorm) {
        const item = a.closest('div[role="button"]') || a.closest('div[class*="Item-sc"]');
        if (item) {
          const qtyBox = item.querySelector('div[class*="ItemQuantityBox"]');
          if (qtyBox) return 'quantity-box';
        }
      }
    }

    // Check 3: Any collection item with a quantity box at all (something is selected)
    const anyQty = document.querySelector('div[class*="ItemQuantityBox"]');
    if (anyQty) return 'any-quantity-box';

    return null;
  }, nameNorm);

  if (verified) {
    console.log(`  Collection verified as selected (method: ${verified})`);
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Check if the Giphy "reached the limit of 20 tags" error is visible on page.
// Returns true if the error is detected.
// ---------------------------------------------------------------------------
async function checkTagLimitError(page) {
  return page.evaluate(() => {
    const body = document.body.innerText || '';
    return /reached the limit|limit of 20 tags/i.test(body);
  });
}

// ---------------------------------------------------------------------------
// Reliably type into a React-controlled input without dropping characters.
// Uses execCommand('insertText') which fires the proper synthetic events.
// ---------------------------------------------------------------------------
async function typeReliably(page, element, text) {
  await element.click({ clickCount: 3 });
  await page.waitForTimeout(300);
  await page.evaluate((el, val) => {
    el.focus();
    document.execCommand('selectAll', false, null);
    document.execCommand('insertText', false, val);
  }, element, text);
  await page.waitForTimeout(500);
}

// ---------------------------------------------------------------------------
// Poll the page every 3 minutes until the "Open Channel" link appears,
// logging "Uploading x of y" status on each check.
// ---------------------------------------------------------------------------
async function waitForUploadCompletion(page) {
  const CHECK_INTERVAL_MS = 3 * 60 * 1000; // 3 minutes
  const MAX_TOTAL_WAIT_MS = 90 * 60 * 1000; // 90-minute safety cap
  const startTime = Date.now();

  console.log('Monitoring upload progress (will check every 3 minutes)...');

  // Brief pause so the upload request has time to register before first check
  await page.waitForTimeout(15_000);

  while (Date.now() - startTime < MAX_TOTAL_WAIT_MS) {
    // ---- Check for "Open Channel" anchor --------------------------------
    const done = await page.evaluate(() =>
      Array.from(document.querySelectorAll('a'))
        .some(a => a.textContent.trim() === 'Open Channel')
    ).catch(() => false);

    if (done) {
      console.log('  "Open Channel" button detected — all uploads complete!');
      return;
    }

    // ---- Read current "Uploading x of y" progress text ------------------
    const progressText = await page.evaluate(() => {
      for (const s of document.querySelectorAll('span')) {
        if (/Uploading\s+\d+\s+of\s+\d+/i.test(s.textContent || '')) {
          return s.textContent.trim();
        }
      }
      return null;
    }).catch(() => null);

    const elapsed = Math.round((Date.now() - startTime) / 60_000);
    if (progressText) {
      console.log(`  [${elapsed}m elapsed] ${progressText} — checking again in 3 minutes...`);
    } else {
      console.log(`  [${elapsed}m elapsed] No upload progress text visible yet — checking again in 3 minutes...`);
    }

    await page.waitForTimeout(CHECK_INTERVAL_MS);
  }

  console.log('  Max wait time (90 min) reached, proceeding anyway.');
}

// Main function
async function main() {
  console.log('Launching browser...');
  const browser = await puppeteer.launch({
    headless: false,
    defaultViewport: null,
    args: ['--start-maximized']
  });

  const page = await browser.newPage();
  
  // Load metadata quotes map from CLI arg
  let quotesMap = {};
  try {
    const raw = fs.readFileSync(metadataJsonPath, 'utf8');
    quotesMap = JSON.parse(raw);
    console.log(`Loaded metadata: ${metadataJsonPath}`);
  } catch (e) {
    console.warn(`Could not load ${metadataJsonPath}, falling back to filename quotes.`);
  }
  
  // Navigate to login page
  console.log(`Navigating to ${LOGIN_URL}...`);
  await page.goto(LOGIN_URL, { waitUntil: 'networkidle2' });

  // Ensure credentials exist
  if (!USERNAME || !PASSWORD) {
    console.error('Missing username or password. Please set username and pword in .env');
    await browser.close();
    rl.close();
    return;
  }

  // Fill login form and submit
  console.log('Signing in automatically with .env credentials...');
  await page.waitForSelector('input[name="email"]', { timeout: 15000 });
  await page.type('input[name="email"]', USERNAME, { delay: 40 });
  await page.type('input[name="password"]', PASSWORD, { delay: 40 });

  let loginButton = await page.$('button[type="submit"]');
  if (!loginButton) {
    const xpathButtons = await page.$x("//button[contains(., 'Log In') or contains(., 'Log in')]");
    if (xpathButtons && xpathButtons.length) {
      loginButton = xpathButtons[0];
    }
  }
  if (!loginButton) {
    const xpathSpanButtons = await page.$x("//span[contains(., 'Log In') or contains(., 'Log in')]/parent::button");
    if (xpathSpanButtons && xpathSpanButtons.length) {
      loginButton = xpathSpanButtons[0];
    }
  }
  if (loginButton) {
    await loginButton.click();
  } else {
    console.log('Login button not found automatically, submitting via Enter key.');
    await page.keyboard.press('Enter');
  }

  await Promise.race([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 20000 }).catch(() => null),
    page.waitForTimeout(5000)
  ]);

  if (page.url().includes('/login')) {
    console.warn('Still on login page; check credentials or captcha.');
  } else {
    console.log('Login successful, current URL:', page.url());
  }

  // Collect ALL GIFs from gifs_output (including subdirectories)
  const rawGifFiles = getAllGifFiles(FOLDER_GIF_DIR);
  // Filter out GIFs already marked as uploaded
  const allGifFiles = rawGifFiles.filter(gifPath => {
    const entry = quotesMap[path.basename(gifPath)];
    return !(entry && entry.uploaded === true);
  });
  if (REVERSE_FLAG) {
    allGifFiles.reverse();
    console.log('Reverse order enabled — processing GIFs from last to first.');
  }

  const skippedCount = rawGifFiles.length - allGifFiles.length;
  console.log(`\nFound ${rawGifFiles.length} total GIFs in ${FOLDER_GIF_DIR}`);
  if (skippedCount > 0) {
    console.log(`Skipping ${skippedCount} already uploaded. ${allGifFiles.length} remaining.`);
  }

  if (allGifFiles.length === 0) {
    console.log('No GIFs to upload!');
    await browser.close();
    rl.close();
    return;
  }

  // Navigate to upload page
  console.log(`Navigating to ${UPLOAD_URL}...`);
  await page.goto(UPLOAD_URL, { waitUntil: 'networkidle2' });

  // Upload in batches of UPLOAD_BATCH_SIZE
  const totalBatches = Math.ceil(allGifFiles.length / UPLOAD_BATCH_SIZE);
  console.log(`${allGifFiles.length} GIFs to upload in ${totalBatches} batch(es) of up to ${UPLOAD_BATCH_SIZE}`);

  for (let batchStart = 0; batchStart < allGifFiles.length; batchStart += UPLOAD_BATCH_SIZE) {
    const gifFiles = allGifFiles.slice(batchStart, batchStart + UPLOAD_BATCH_SIZE);
    const batchNum = Math.floor(batchStart / UPLOAD_BATCH_SIZE) + 1;

      // Navigate to upload page (for batch 2+, go back for next batch)
      if (batchStart > 0) {
        console.log(`\n--- Batch ${batchNum}/${totalBatches}: Returning to upload page ---`);
        await page.goto(UPLOAD_URL, { waitUntil: 'networkidle2' });
      }

    // CHECKPOINT: Show which batch
    console.log('\n' + '='.repeat(60));
    console.log(`Batch ${batchNum}/${totalBatches}`);
    console.log(`Files in this batch: ${gifFiles.length}`);
    console.log('='.repeat(60));

    // Metadata for this batch
    const filesToProcess = gifFiles;
    
    // Prepare file metadata for each file
    // Tag priority order: index number -> quote -> essential tags -> tags -> cast (max 20 total)
    const fileMetadata = filesToProcess.map((gifPath, i) => {
      const filename = path.basename(gifPath);
      const entry = quotesMap[filename] || {};
      let quote = typeof entry.quote === 'string' ? entry.quote : (extractQuoteFromFilename(filename) || '');
      const hasQuote = Boolean(quote && quote.trim());

      // Per-GIF tags: quote + essential tags
      const tags = [];
      const seen = new Set();
      let totalChars = 0;
      const addTag = (raw) => {
        const t = sanitizeQuoteTag(raw);
        if (t.length > 0 && !seen.has(t) && tags.length < 20) {
          const added = tags.length === 0 ? t.length : t.length + 2;
          if (totalChars + added > 250) return;
          seen.add(t);
          tags.push(t);
          totalChars += added;
        }
      };
      if (quote) addTag(quote);
      for (const t of essentialTags) addTag(t);

      return {
        path: gifPath,
        filename: filename,
        tags: tags,
        description: quote || '',
        hasQuote,
        hasTagsToAdd: tags.length > 0
      };
    });

    try {
      // Upload all GIFs in this folder via the file input
      console.log('  Locating file input for bulk upload...');
      const fileInput = await page.waitForSelector('input[type="file"][multiple]', { timeout: 15000 });
      await fileInput.uploadFile(...gifFiles);
      console.log(`  Submitted ${gifFiles.length} GIFs for upload...`);

      // Wait for Add Info box to load (Add tags input visible) — indicates we're ready to tag and upload
      console.log('  Waiting for Add Info box to load...');
      const addInfoInput = await page.waitForSelector(
        'input[placeholder="Add tags"]',
        { visible: true, timeout: 60000 }
      ).catch(() => null);
      if (addInfoInput) {
        console.log('  Add Info box is visible.');
      } else {
        console.log('  Add Info box wait timed out, proceeding anyway.');
      }

      // Wait for GIF rows to appear
      await page.waitForFunction(
        (expected) => document.querySelectorAll('div.Item-sc-glenzl').length >= expected,
        { timeout: 40000 },
        Math.min(gifFiles.length, 100)
      ).catch(() => null);

      const gifRows = await page.$$('div.Item-sc-glenzl');
      console.log(`Found ${gifRows.length} GIF rows (accordions) on page`);
      console.log(`Tagging up to ${Math.min(gifRows.length, fileMetadata.length)} GIFs for this batch`);

      // Select collection FIRST — before adding any tags
      // Collection MUST be confirmed before we proceed to tagging
      let collectionReady = false;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          console.log(`Selecting collection (attempt ${attempt}/3): ${collectionName}`);
          await selectOrCreateCollection(page, collectionName);
        } catch (e) {
          console.log(`  Error selecting collection: ${e.message}`);
        }
        await page.waitForTimeout(1500);
        const isSelected = await verifyCollectionSelected(page, collectionName);
        if (isSelected) {
          collectionReady = true;
          break;
        }
        console.log(`  Collection not verified on attempt ${attempt}, retrying...`);
        await page.waitForTimeout(2000);
      }

      if (!collectionReady) {
        console.error('\n' + '!'.repeat(60));
        console.error('FATAL: Could not select or create collection before tagging!');
        console.error('Collection: ' + collectionName);
        console.error('The browser is left open for debugging.');
        console.error('!'.repeat(60));
        await new Promise(() => {}); // Freeze forever
      }
      console.log('Collection confirmed. Proceeding to add tags...');

      // Add global tags in the "Add Info" section (essential -> tags -> cast, max 20)
      // Global tags: essential + movie + cast, max 15 tags (leave room for per-GIF quote)
      const globalTags = [];
      const globalSeen = new Set();
      let globalTotalChars = 0;
      const MAX_GLOBAL_TAGS = 15;
      const addGlobalTag = (raw) => {
        const t = sanitizeQuoteTag(raw);
        if (t.length > 0 && !globalSeen.has(t) && globalTags.length < MAX_GLOBAL_TAGS) {
          const added = globalTags.length === 0 ? t.length : t.length + 2;
          if (globalTotalChars + added > 250) return;
          globalSeen.add(t);
          globalTags.push(t);
          globalTotalChars += added;
        }
      };
      for (const t of essentialTags) addGlobalTag(t);
      for (const t of movieTags) addGlobalTag(t);
      for (const t of castTags) addGlobalTag(t);
      // Final safety: enforce 250 char limit
      while (globalTags.join(', ').length > 250 && globalTags.length > 1) {
        globalTags.pop();
      }
      const globalTagsString = globalTags.join(', ');

      try {
        console.log('Adding global tags in Add Info section...');
        const addInfoTagsInputHandles = await page.$x("//div[normalize-space(.)=\"Add Info\"]/../..//input[translate(@placeholder,'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz')='add tags']");
        const addInfoTagsInput = addInfoTagsInputHandles && addInfoTagsInputHandles[0];
        if (addInfoTagsInput && globalTagsString.length > 0) {
          let tagsToAdd = [...globalTags];
          let success = false;

          for (let attempt = 0; attempt < 3 && !success; attempt++) {
            const currentString = tagsToAdd.join(', ');
            console.log(`  Trying to add these global tags: "${currentString}"`);
            await addInfoTagsInput.click({ clickCount: 3 });
            await page.waitForTimeout(200);
            await addInfoTagsInput.type(currentString, { delay: 50 });
            await page.waitForTimeout(300);

            let addBtnHandles = await page.$x("//div[contains(@class,'Title-sc-dtewrf') and contains(., 'Add Info')]/ancestor::div[contains(@class,'GridBlock-sc-15c4h63')]//button[contains(@class,'Button-sc-oi7m9l')]");
            let addBtn = addBtnHandles && addBtnHandles[0];
            if (addBtn) {
              await addBtn.click();
            } else {
              await page.keyboard.press('Enter');
            }
            await page.waitForTimeout(3000);

            // Check for tag limit error
            const hasError = await checkTagLimitError(page);
            if (hasError) {
              console.log(`  Tag limit error detected! Removing last ${Math.ceil(tagsToAdd.length / 3)} tags and retrying...`);
              // Remove roughly a third of tags from the end
              const removeCount = Math.max(1, Math.ceil(tagsToAdd.length / 3));
              tagsToAdd = tagsToAdd.slice(0, tagsToAdd.length - removeCount);
              // Clear the input
              await addInfoTagsInput.click({ clickCount: 3 });
              await page.keyboard.press('Backspace');
              await page.waitForTimeout(500);
            } else {
              success = true;
              console.log(`  Added global tags (${tagsToAdd.length}): ${currentString}`);
            }
          }
          if (!success) {
            console.log('  WARN: Could not add global tags after 3 attempts.');
          }
        } else {
          console.log('  Add Info tags input not found or no global tags, skipping.');
        }
      } catch (e) {
        console.log('  Error adding global tags in Add Info:', e.message);
      }

      // Process each GIF's tag field, opening the matching row by filename
      const itemsToProcess = Math.min(gifRows.length, fileMetadata.length);
      for (let i = 0; i < itemsToProcess; i++) {
        const metadata = fileMetadata[i];
        console.log(`\n[${i + 1}/${itemsToProcess}] Processing: ${metadata.filename}`);
        
        // Skip GIFs with nothing to tag (no quote and no actors)
        if (!metadata.hasTagsToAdd) {
          console.log('  No quote or actors for this GIF, skipping tagging/opening.');
          continue;
        }

        try {
          // Find the container that matches this filename by label text
          const literal = toXPathLiteral(metadata.filename);
          const rowMatches = await page.$x(
            `//span[contains(@class,"Label-sc-12y1hkg") and normalize-space(text())=${literal}]/ancestor::div[contains(@class,"Container-sc-7cfcqn")]`
          );
          if (!rowMatches || rowMatches.length === 0) {
            console.log('  Could not find row for this filename via label span, skipping.');
            continue;
          }

          const row = rowMatches[0];

          // Scroll row into view (center)
          await page.evaluate((el) => {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }, row);
          await page.waitForTimeout(400);

          // Expand/click the row (click the arrow if present) for every item
          console.log('  Expanding row / clicking arrow...');
          let arrow = await row.$('div.ToolButton-sc-3ci5mj, div.ArrowButton-sc-mxmmvb, i.ss-navigatedown');
          if (!arrow) {
            const arrows = await row.$$('div.ToolButton-sc-3ci5mj, div.ArrowButton-sc-mxmmvb, i.ss-navigatedown');
            if (arrows && arrows.length) arrow = arrows[0];
          }
          if (arrow) {
            await arrow.click();
          } else {
            await row.click(); // fallback
          }
          await page.waitForTimeout(600);

          // Find the tag input inside this row
          console.log('  Locating tag input...');
          let tagInput = await row.$('input[placeholder*="Add tags" i], input.Input-sc-xhq6df');
          if (!tagInput) {
            // Try waiting until the input appears inside this row
            await page.waitForFunction(
              (el) => !!el.querySelector('input[placeholder*="Add tags" i], input.Input-sc-xhq6df'),
              { timeout: 3000 },
              row
            ).catch(() => null);
            tagInput = await row.$('input[placeholder*="Add tags" i], input.Input-sc-xhq6df');
          }
          if (!tagInput) {
            console.log('  Tag input not found for this GIF, skipping.');
            continue;
          }

          // Scroll tag input to center for visibility
          await page.evaluate((el) => {
            el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }, tagInput);
          await page.waitForTimeout(300);

          // Per-GIF tags (just the quote — global tags already applied via Add Info)
          let tagsToAdd = metadata.tags.slice(0, 5); // max 5 per-GIF tags
          let tagsString = tagsToAdd.join(', ');
          if (tagsString.length > 250) {
            tagsString = tagsString.slice(0, 250);
          }

          try {
            let success = false;
            for (let attempt = 0; attempt < 2 && !success; attempt++) {
              console.log(`  Trying to add these tags: "${tagsString}"`);
              await tagInput.click({ clickCount: 3 });
              await page.waitForTimeout(200);
              await tagInput.type(tagsString, { delay: 100 });
              await page.waitForTimeout(2000);

              // Find and click the Add Tag button near this input
              let addTagButton = await row.$('button.Button-sc-oi7m9l, button.Button-sc-1dyozow, button:has(svg)');
              if (!addTagButton) {
                const buttons = await row.$$('button');
                if (buttons && buttons.length) {
                  for (const btn of buttons) {
                    const txt = await page.evaluate(el => (el.textContent || '').toLowerCase(), btn);
                    if (txt.includes('add')) { addTagButton = btn; break; }
                  }
                }
              }

              if (addTagButton) {
                await addTagButton.click();
              } else {
                await page.keyboard.press('Enter');
              }
              await page.waitForTimeout(1500);

              // Check for tag limit error
              const hasError = await checkTagLimitError(page);
              if (hasError) {
                console.log('  Tag limit error! Clearing input and skipping per-GIF tags for this GIF.');
                await tagInput.click({ clickCount: 3 });
                await page.keyboard.press('Backspace');
                await page.waitForTimeout(500);
                success = true; // move on, global tags are enough
              } else {
                success = true;
                console.log(`  Added tags: ${tagsString}`);
              }
            }
          } catch (tagError) {
            console.log(`  Error adding tags: ${tagError.message}`);
            try {
              await tagInput.click({ clickCount: 3 });
              await page.keyboard.press('Backspace');
              await page.waitForTimeout(80);
            } catch (e) {}
          }
          
          console.log(`  Completed tags for: ${metadata.filename}`);
          
        } catch (error) {
          console.error(`Error processing ${metadata.filename}:`, error.message);
          // Continue with next file
        }
      }
      
      console.log(`\nFinished adding tags to batch ${batchNum}/${totalBatches}`);

      // Click Upload to GIPHY button
      try {
        // Re-select collection right before clicking upload
        console.log(`Re-selecting collection before upload: ${collectionName}`);
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            await selectOrCreateCollection(page, collectionName);
          } catch (e) {
            console.log(`  Error selecting collection (attempt ${attempt}): ${e.message}`);
          }
          const isSelected = await verifyCollectionSelected(page, collectionName);
          if (isSelected) break;
          console.log(`  Collection not verified (attempt ${attempt}/3), retrying...`);
          await page.waitForTimeout(2000);
        }

        // Final verification — HALT if collection is not selected
        const finalCheck = await verifyCollectionSelected(page, collectionName);
        if (!finalCheck) {
          console.error('\n' + '!'.repeat(60));
          console.error('FATAL: No collection selected! Halting before upload.');
          console.error('The browser is left open for debugging.');
          console.error('Check the collection panel manually and fix the issue.');
          console.error('!'.repeat(60));
          // Freeze forever — do not close browser, do not proceed
          await new Promise(() => {});
        }

        console.log('Clicking Upload to GIPHY...');
        // If consent/agree button is present and blocking, click it first
        const agreeBtn = await page.$('#didomi-notice-agree-button');
        if (agreeBtn) {
          console.log('  Found Agree button, clicking...');
          await agreeBtn.click();
          await page.waitForTimeout(3000);
        }

        const uploadBtn = await page.$x("//div[contains(@class,'Button-sc-fko3q9') and contains(., 'Upload to GIPHY')]");
        if (uploadBtn && uploadBtn.length) {
          await uploadBtn[0].click();
          console.log('Waiting for uploads to finish (progress text or Open Channel)...');
          // Enforce minimum 5-minute wait while also checking for completion
          const MIN_WAIT_MS = 5 * 60 * 1000;
          const startWait = Date.now();

          const waitForProgressOrOpen = async () => {
            try {
              await Promise.race([
                page.waitForFunction(
                  () => {
                    const open = document.querySelector('a.GradientBlock-sc-mtbfu0.GradientButton-sc-o939k5.Button-sc-fko3q9[href*="channel"]');
                    if (open) return true;
                    const progress = Array.from(document.querySelectorAll('span')).some(s => /Uploading\s+\d+\s+of\s+\d+/i.test(s.textContent || ''));
                    return progress;
                  },
                  { timeout: MIN_WAIT_MS }
                ).catch(() => null),
                page.waitForTimeout(MIN_WAIT_MS)
              ]);
            } catch (e) {
              // ignore
            }
          };

          await waitForProgressOrOpen();

          const remainingWait = Math.max(0, MIN_WAIT_MS - (Date.now() - startWait));
          if (remainingWait > 0) {
            await page.waitForTimeout(remainingWait);
          }

          // After minimum wait, continue waiting until Open Channel appears or progress text disappears (additional grace up to 3 minutes)
          await Promise.race([
            page.waitForFunction(
              () => !!document.querySelector('a.GradientBlock-sc-mtbfu0.GradientButton-sc-o939k5.Button-sc-fko3q9[href*="channel"]'),
              { timeout: 180000 }
            ).catch(() => null),
            page.waitForFunction(
              () => !Array.from(document.querySelectorAll('span')).some(s => /Uploading\s+\d+\s+of\s+\d+/i.test(s.textContent || '')),
              { timeout: 180000 }
            ).catch(() => null),
            page.waitForTimeout(180000)
          ]);

          console.log('Upload sequence finished (minimum wait elapsed and completion detected or grace period expired).');
          
          // After uploads, wait up to 15 minutes but check every 5 seconds for "Open Channel" button
          const COOLDOWN_MS = 15 * 60 * 1000;
          const POLL_INTERVAL_MS = 5_000;
          const cooldownStart = Date.now();
          let cooldownSkipped = false;
          let lastMinuteLogged = Math.ceil(COOLDOWN_MS / 60_000);

          while (Date.now() - cooldownStart < COOLDOWN_MS) {
            // Log remaining time once per minute
            const elapsedMs = Date.now() - cooldownStart;
            const remainingMinutes = Math.ceil((COOLDOWN_MS - elapsedMs) / 60_000);
            if (remainingMinutes < lastMinuteLogged) {
              lastMinuteLogged = remainingMinutes;
              console.log(`Waiting for cooldown: ${remainingMinutes} minute(s) remaining before prompt...`);
            }

            // Check if "Open Channel" button is visible and clickable
            const openChannelVisible = await page.evaluate(() => {
              const link = document.querySelector('a.GradientBlock-sc-mtbfu0.GradientButton-sc-o939k5.Button-sc-fko3q9[href*="channel"]');
              if (!link) return false;
              const rect = link.getBoundingClientRect();
              return rect.width > 0 && rect.height > 0;
            }).catch(() => false);

            if (openChannelVisible) {
              console.log('"Open Channel" button detected during cooldown — skipping remaining wait.');
              cooldownSkipped = true;
              break;
            }

            await page.waitForTimeout(POLL_INTERVAL_MS);
          }

          if (!cooldownSkipped) {
            console.log('Cooldown complete (15 minutes elapsed).');
          }
          console.log(`${batchStart + gifFiles.length < allGifFiles.length ? 'Proceeding to next batch.' : 'Proceeding to next folder.'}`);

          // Mark this batch as uploaded in gifs_metadata.json
          try {
            for (const gifPath of gifFiles) {
              const filename = path.basename(gifPath);
              if (!quotesMap[filename]) quotesMap[filename] = {};
              quotesMap[filename].uploaded = true;
            }
            fs.writeFileSync(metadataJsonPath, JSON.stringify(quotesMap, null, 2), 'utf8');
            console.log(`  Saved upload progress for ${gifFiles.length} GIFs to ${metadataJsonPath}`);
          } catch (saveErr) {
            console.log('  WARN: Could not save upload progress:', saveErr.message);
          }
        } else {
          console.log('  Upload button not found.');
        }
      } catch (e) {
        console.log('  Error clicking Upload to GIPHY:', e.message);
      }
      
      
    } catch (error) {
      console.error(`Error uploading files:`, error.message);
    }
    
  } // end batch loop

  console.log(`\nAll ${totalBatches} batch(es) processed!`);
  await browser.close();
  rl.close();
  return;
}

// Run the main function
main().catch(error => {
  console.error('Error:', error);
  rl.close();
  process.exit(1);
});

