require("dotenv").config();
const express = require("express");
const Anthropic = require("@anthropic-ai/sdk").default;
const cheerio = require("cheerio");

const app = express();
const port = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static("public"));

const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36";

// Fetch poem by title from PoetryDB (free public-domain poetry API, no key needed)
async function fetchPoemByTitle(title, author) {
  const enc = encodeURIComponent;
  const endpoint = author
    ? `https://poetrydb.org/title,author/${enc(title)};${enc(author)}`
    : `https://poetrydb.org/title/${enc(title)}`;

  const res = await fetch(endpoint);
  if (!res.ok) {
    throw new Error(`Poem search failed (HTTP ${res.status}). Try pasting the poem text instead.`);
  }
  const data = await res.json();
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(
      `Couldn't find "${title}"${author ? ` by ${author}` : ""}. The search only covers classic public domain poems — try pasting the poem text instead.`
    );
  }

  // Prefer an exact title match, otherwise the first result
  const wanted = title.toLowerCase();
  const match = data.find((p) => p.title.toLowerCase() === wanted) || data[0];
  console.log("PoetryDB match:", match.title, "/", match.author);
  return { title: match.title, author: match.author, lines: cleanLines(match.lines) };
}

// Collapse runs of blank lines into single stanza breaks and trim the ends
function cleanLines(lines) {
  const cleaned = [];
  let lastWasEmpty = false;
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line.trim() === "") {
      if (!lastWasEmpty && cleaned.length > 0) {
        cleaned.push("");
        lastWasEmpty = true;
      }
    } else {
      cleaned.push(line);
      lastWasEmpty = false;
    }
  }
  if (cleaned.length > 0 && cleaned[cleaned.length - 1] === "") cleaned.pop();
  return cleaned;
}

// Fetch poem from a URL by scraping the page directly
async function fetchPoemByUrl(url) {
  if (url.includes("poetryfoundation.org")) {
    throw new Error(
      "Poetry Foundation blocks automated access. Please use an AllPoetry link instead, or search by title."
    );
  }

  const res = await fetch(url, {
    headers: { "User-Agent": BROWSER_UA },
  });
  if (res.status === 403 || res.status === 429 || res.status === 503) {
    throw new Error(
      "That site blocks automated access, so the poem can't be fetched from the link. Try searching by title, or paste the poem text instead."
    );
  }
  if (!res.ok) {
    throw new Error(`Failed to fetch URL (HTTP ${res.status}). Try pasting the poem text instead.`);
  }
  const html = await res.text();
  const $ = cheerio.load(html);

  // Remove noise
  $("script, style, nav, footer, header").remove();

  let title = "";
  let author = "";
  let lines = [];

  if (url.includes("allpoetry.com")) {
    title = $("h1").first().text().trim();
    // Author name is in the main_poem section before the h1
    author =
      $(".main_poem a[href^='/']")
        .filter((_, el) => {
          const href = $(el).attr("href") || "";
          // Author links are like /Donald-Marquis (single path segment, no further slashes)
          return /^\/[A-Z]/.test(href) && !href.includes("/poem");
        })
        .first()
        .text()
        .trim() || "Unknown";
    // Poem text is in .poem_body inside a div with class like orig_XXXXX
    const poemDiv = $(".poem_body [class^='orig_']").first();
    const poemHtml = poemDiv.html() || $(".poem_body").first().html() || "";
    lines = poemHtml
      .split(/<br\s*\/?>/)
      .map((l) => cheerio.load(`<span>${l}</span>`).text().trimEnd());
  } else {
    // Generic fallback: extract body text and use Claude to structure it
    const bodyText = $("body").text().replace(/\s+/g, " ").trim().slice(0, 15000);
    return formatAsPoem(
      `Extract the poem from this page content:\n\n${bodyText}`
    );
  }

  const cleaned = cleanLines(lines);

  if (cleaned.length === 0) {
    throw new Error("Could not extract poem lines from page");
  }

  return { title, author, lines: cleaned };
}

// Use Claude to format text into structured poem JSON (fallback)
async function formatAsPoem(content) {
  const formatResponse = await client.messages.create({
    model: "claude-haiku-4-5-20251001",
    max_tokens: 2048,
    system:
      "You extract poems from provided content and output valid JSON only. No commentary, no markdown.",
    messages: [
      {
        role: "user",
        content: `${content}\n\nIf the full poem text is present, output it as a JSON object: {"title":"...","author":"...","lines":["line 1","line 2",...]}
Use "" for stanza breaks.
If the poem could not be found, output: {"error":"Could not find this poem. Try pasting an AllPoetry URL instead."}
If the poem is under copyright (author died after 1955 AND poem published after 1928), output: {"error":"This poem may be under copyright. Try pasting an AllPoetry URL instead."}
Output ONLY the JSON.`,
      },
      {
        role: "assistant",
        content: "{",
      },
    ],
  });

  let text = "{" + formatResponse.content[0].text.trim();
  text = text.replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "");
  return JSON.parse(text);
}

app.post("/api/fetch-poem", async (req, res) => {
  const { title, author, url } = req.body;

  if (!title && !url) {
    return res.status(400).json({ error: "Title or URL is required" });
  }

  try {
    let poem;
    if (url) {
      console.log("Fetching poem from URL:", url);
      poem = await fetchPoemByUrl(url);
    } else {
      console.log("Searching for poem:", title, author || "");
      poem = await fetchPoemByTitle(title, author);
    }

    console.log("Parsed poem:", JSON.stringify(poem, null, 2));

    if (poem.error) {
      throw new Error(poem.error);
    }

    if (!poem.title || !poem.author || !Array.isArray(poem.lines)) {
      console.error("Invalid structure. Keys found:", Object.keys(poem));
      throw new Error("Invalid poem structure");
    }

    res.json(poem);
  } catch (err) {
    console.error("Error fetching poem:", err);
    const message = err.message || "Failed to fetch poem. Please try again.";
    res.status(500).json({ error: message });
  }
});

app.listen(port, () => {
  console.log(`Poetry Memoriser running at http://localhost:${port}`);
});
