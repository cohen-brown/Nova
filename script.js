const YOUTUBE_API_KEY = "AIzaSyCTMbo5hni2qVOv1bZJYgsdf8EgFrlH0nI";
const COUNTRY = "US";

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];

const content = $(".content");
const searchInput = $("#search-input");
const progress = $(".progress-slider");
const volumeSlider = $(".volume-slider");

function readStorage(key, fallback) {
    try {
        return JSON.parse(localStorage.getItem(key)) ?? fallback;
    } catch {
        return fallback;
    }
}

let likedSongs = readStorage("nova_liked", []);
let playlists = readStorage("nova_playlists", []);
let recentSongs = readStorage("nova_recent", []);
let volume = readStorage("nova_volume", 70);
let shuffle = readStorage("nova_shuffle", false);
let repeat = readStorage("nova_repeat", false);

let player = null;
let playerReady = false;
let currentSong = null;
let currentQueue = [];
let currentIndex = -1;
let currentPage = "home";
let currentData = null;
let displayedSongs = [];
let pendingSong = null;
let videoCandidates = [];
let candidateIndex = 0;
let activeVideoId = null;
let searchTimer = null;
let searchRequest = 0;
let playbackRequest = 0;
let seeking = false;
let muted = false;
let toastTimer = null;
let pageHistory = [];
let forwardHistory = [];

const searchCache = new Map();
const videoCache = new Map();

function saveLibrary() {
    localStorage.setItem("nova_liked", JSON.stringify(likedSongs));
    localStorage.setItem("nova_playlists", JSON.stringify(playlists));
    localStorage.setItem("nova_recent", JSON.stringify(recentSongs));
    localStorage.setItem("nova_volume", JSON.stringify(volume));
    localStorage.setItem("nova_shuffle", JSON.stringify(shuffle));
    localStorage.setItem("nova_repeat", JSON.stringify(repeat));
}

function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

function normalize(value) {
    return String(value ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function formatTime(seconds) {
    seconds = Math.max(0, Math.floor(Number(seconds) || 0));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function safeURL(value) {
    try {
        const url = new URL(value);

        if (url.protocol === "https:") {
            return url.href;
        }
    } catch {
        return "";
    }

    return "";
}

function artworkHTML(song, icon = "music") {
    const artwork = safeURL(song?.artwork);

    return `<div class="artwork"><i class="icon icon-${icon}"></i>${artwork ? `<img src="${escapeHTML(artwork)}" alt="${escapeHTML(song.title || "Album artwork")}" loading="lazy">` : ""}</div>`;
}

document.addEventListener("error", event => {
    if (event.target instanceof HTMLImageElement && event.target.closest(".artwork")) {
        event.target.remove();
    }
}, true);

function showToast(message) {
    $(".nova-toast")?.remove();
    clearTimeout(toastTimer);

    const toast = document.createElement("div");
    toast.className = "nova-toast";
    toast.textContent = message;
    toast.setAttribute("role", "status");

    document.body.appendChild(toast);

    toastTimer = setTimeout(() => toast.remove(), 3000);
}

function setStatus(message) {
    $(".youtube-status").textContent = message;
}

function loading() {
    content.innerHTML = `<div class="loading-spinner"></div>`;
}

function emptyState(title, description, icon = "music") {
    content.innerHTML = `<div class="empty-state"><i class="icon icon-${icon}"></i><h2>${escapeHTML(title)}</h2><p>${escapeHTML(description)}</p></div>`;
}

function jsonp(url) {
    return new Promise((resolve, reject) => {
        const callback = `nova_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const script = document.createElement("script");

        const cleanup = () => {
            clearTimeout(timeout);
            script.remove();
            delete window[callback];
        };

        const timeout = setTimeout(() => {
            cleanup();
            reject(new Error("Music search timed out."));
        }, 12000);

        window[callback] = data => {
            cleanup();
            resolve(data);
        };

        script.onerror = () => {
            cleanup();
            reject(new Error("Unable to contact iTunes."));
        };

        script.src = `${url}&callback=${callback}`;
        document.head.appendChild(script);
    });
}

function convertSong(item) {
    return {
        id: String(item.trackId),
        title: item.trackName,
        artist: item.artistName,
        album: item.collectionName || "",
        artwork: safeURL(item.artworkUrl100 || item.artworkUrl60 || ""),
        duration: Math.round((item.trackTimeMillis || 0) / 1000),
        genre: item.primaryGenreName || "",
        storeURL: safeURL(item.trackViewUrl)
    };
}

function updateSavedMetadata(songs) {
    const metadata = new Map(songs.map(song => [song.id, song]));

    const refresh = list => list.map(song => metadata.has(song.id) ? { ...song, ...metadata.get(song.id) } : song);

    likedSongs = refresh(likedSongs);
    recentSongs = refresh(recentSongs);
    currentQueue = refresh(currentQueue);

    playlists.forEach(playlist => {
        playlist.songs = refresh(playlist.songs);
    });

    if (currentSong && metadata.has(currentSong.id)) {
        currentSong = { ...currentSong, ...metadata.get(currentSong.id) };
        updateTrackInformation();
    }

    saveLibrary();
    renderSidebar();
}

async function searchITunes(query, limit = 50) {
    const key = `${normalize(query)}:${limit}`;

    if (searchCache.has(key)) {
        return searchCache.get(key);
    }

    const params = new URLSearchParams({ term: query, media: "music", entity: "song", country: COUNTRY, limit: String(limit), explicit: "No" });

    const data = await jsonp(`https://itunes.apple.com/search?${params}`);

    const songs = (data.results || []).filter(item => item.trackId && item.trackName && item.trackExplicitness !== "explicit").map(convertSong);

    const unique = [...new Map(songs.map(song => [song.id, song])).values()];

    searchCache.set(key, unique);
    updateSavedMetadata(unique);

    return unique;
}

async function restoreArtwork() {
    const savedSongs = [...likedSongs, ...recentSongs, ...playlists.flatMap(playlist => playlist.songs)];
    const missing = [...new Set(savedSongs.filter(song => !song.artwork).map(song => song.id))];

    if (!missing.length) {
        return;
    }

    for (let index = 0; index < missing.length; index += 50) {
        try {
            const params = new URLSearchParams({ id: missing.slice(index, index + 50).join(","), country: COUNTRY });

            const data = await jsonp(`https://itunes.apple.com/lookup?${params}`);

            const songs = (data.results || []).filter(item => item.trackId && item.trackName && item.trackExplicitness !== "explicit").map(convertSong);

            updateSavedMetadata(songs);
        } catch {
            continue;
        }
    }

    if (currentPage === "home") {
        renderHome();
    } else if (currentPage === "library") {
        renderLibrary();
    } else if (currentPage === "liked") {
        renderSongs("Liked Songs", likedSongs);
    } else if (currentPage === "recent") {
        renderSongs("Recently played", recentSongs);
    } else if (currentPage === "playlist") {
        const playlist = playlists.find(item => item.id === currentData);

        if (playlist) {
            renderSongs(playlist.name, playlist.songs);
        }
    }
}

async function youtubeRequest(endpoint, parameters) {
    if (!YOUTUBE_API_KEY || YOUTUBE_API_KEY === "YOUR_YOUTUBE_API_KEY") {
        throw new Error("Add your YouTube API key to script.js.");
    }

    const params = new URLSearchParams({ ...parameters, key: YOUTUBE_API_KEY });

    const response = await fetch(`https://www.googleapis.com/youtube/v3/${endpoint}?${params}`);
    const data = await response.json();

    if (!response.ok || data.error) {
        throw new Error(data.error?.message || "YouTube request failed.");
    }

    return data;
}

function parseDuration(value) {
    const match = String(value).match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);

    if (!match) {
        return 0;
    }

    return Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0);
}

function scoreVideo(video, song) {
    const title = normalize(video.snippet.title);
    const channel = normalize(video.snippet.channelTitle);
    const songTitle = normalize(song.title);
    const artist = normalize(song.artist);
    const duration = parseDuration(video.contentDetails.duration);
    const difference = Math.abs(duration - song.duration);

    let score = 0;

    if (title.includes(songTitle)) {
        score += 50;
    }

    if (title.includes(artist)) {
        score += 25;
    }

    if (channel.includes(artist)) {
        score += 35;
    }

    if (channel.includes("topic")) {
        score += 15;
    }

    if (title.includes("official audio")) {
        score += 20;
    }

    if (title.includes("official music video")) {
        score += 10;
    }

    if (song.duration > 0) {
        if (difference <= 3) {
            score += 30;
        } else if (difference <= 10) {
            score += 20;
        } else if (difference <= 25) {
            score += 5;
        } else {
            score -= 30;
        }
    }

    const unwanted = ["cover", "karaoke", "slowed", "sped up", "nightcore", "reaction", "instrumental", "remix", "live", "tutorial"];

    for (const word of unwanted) {
        if (title.includes(word) && !songTitle.includes(word)) {
            score -= 35;
        }
    }

    return score;
}

async function findYouTubeVideos(song) {
    if (videoCache.has(song.id)) {
        return videoCache.get(song.id);
    }

    const results = await youtubeRequest("search", { part: "snippet", q: `${song.artist} ${song.title} official audio`, type: "video", videoEmbeddable: "true", videoSyndicated: "true", safeSearch: "strict", maxResults: "8", regionCode: COUNTRY });

    const ids = (results.items || []).map(item => item.id.videoId).filter(Boolean);

    if (!ids.length) {
        throw new Error("No matching YouTube videos found.");
    }

    const details = await youtubeRequest("videos", { part: "snippet,contentDetails,status", id: ids.join(",") });

    const candidates = (details.items || []).filter(video => video.status.embeddable && video.contentDetails.contentRating?.ytRating !== "ytAgeRestricted").map(video => ({
        id: video.id,
        title: video.snippet.title,
        channel: video.snippet.channelTitle,
        score: scoreVideo(video, song)
    })).filter(video => video.score >= 45).sort((a, b) => b.score - a.score);

    if (!candidates.length) {
        throw new Error("No reliable video match found.");
    }

    videoCache.set(song.id, candidates);

    return candidates;
}

function initializeYouTube() {
    window.onYouTubeIframeAPIReady = () => {
        player = new YT.Player("youtube-player", {
            width: "100%",
            height: "200",
            playerVars: { autoplay: 0, controls: 1, playsinline: 1, origin: location.origin },
            events: {
                onReady: () => {
                    playerReady = true;
                    player.setVolume(volume);

                    if (pendingSong) {
                        const song = pendingSong;
                        pendingSong = null;
                        playSong(song);
                    }
                },
                onStateChange: handlePlayerState,
                onError: handlePlayerError,
                onAutoplayBlocked: () => setStatus("Press play in the YouTube player to continue.")
            }
        });
    };

    const script = document.createElement("script");
    script.src = "https://www.youtube.com/iframe_api";
    script.onerror = () => setStatus("Unable to load the YouTube player.");

    document.head.appendChild(script);
}

async function playSong(song, queue = null) {
    if (!song) {
        return;
    }

    if (queue) {
        currentQueue = [...queue];
        currentIndex = currentQueue.findIndex(item => item.id === song.id);
    }

    currentSong = song;
    updateTrackInformation();

    if (!playerReady) {
        pendingSong = song;
        setStatus("Waiting for YouTube...");
        return;
    }

    const request = ++playbackRequest;

    activeVideoId = null;
    videoCandidates = [];
    candidateIndex = 0;

    player.stopVideo();
    setPlayIcon(false);

    progress.value = 0;
    progress.max = Math.max(1, song.duration);

    $("#current-time").textContent = "0:00";
    $("#total-time").textContent = formatTime(song.duration);

    updateSlider(progress);
    setStatus(`Finding ${song.title}...`);

    try {
        const candidates = await findYouTubeVideos(song);

        if (request !== playbackRequest) {
            return;
        }

        videoCandidates = candidates;
        candidateIndex = 0;

        loadCandidate();
    } catch (error) {
        if (request === playbackRequest) {
            setStatus(error.message);
            showToast(error.message);
        }
    }
}

function loadCandidate() {
    const candidate = videoCandidates[candidateIndex];

    if (!candidate) {
        activeVideoId = null;
        setStatus("No playable video found.");
        return;
    }

    activeVideoId = candidate.id;

    player.loadVideoById(candidate.id);
    player.setVolume(volume);

    if (muted) {
        player.mute();
    } else {
        player.unMute();
    }

    setStatus(`${candidate.title} — ${candidate.channel}`);
}

function handlePlayerError() {
    if (!activeVideoId) {
        return;
    }

    candidateIndex++;

    if (candidateIndex < videoCandidates.length) {
        loadCandidate();
    } else {
        activeVideoId = null;
        setPlayIcon(false);
        setStatus("All matching videos are unavailable.");
        showToast("Unable to play this song.");
    }
}

function handlePlayerState(event) {
    setPlayIcon(event.data === YT.PlayerState.PLAYING);

    if (event.data === YT.PlayerState.PLAYING && currentSong && player.getVideoData().video_id === activeVideoId) {
        recentSongs = [currentSong, ...recentSongs.filter(song => song.id !== currentSong.id)].slice(0, 100);

        saveLibrary();

        if (currentPage === "home") {
            renderHome();
        }
    }

    if (event.data === YT.PlayerState.ENDED && activeVideoId) {
        if (repeat) {
            player.seekTo(0, true);
            player.playVideo();
        } else {
            nextSong(true);
        }
    }
}

function setPlayIcon(playing) {
    $("#play-button").innerHTML = `<i class="icon icon-${playing ? "pause" : "play"}"></i>`;
    $("#play-button").setAttribute("aria-label", playing ? "Pause" : "Play");
}

function togglePlayback() {
    if (!playerReady) {
        showToast("YouTube is still loading.");
        return;
    }

    if (!activeVideoId) {
        if (currentSong) {
            playSong(currentSong);
        } else if (displayedSongs.length) {
            playSong(displayedSongs[0], displayedSongs);
        } else {
            showToast("Choose a song first.");
        }

        return;
    }

    if (player.getPlayerState() === YT.PlayerState.PLAYING) {
        player.pauseVideo();
    } else {
        player.playVideo();
    }
}

function nextSong(automatic = false) {
    if (!currentQueue.length) {
        return;
    }

    let index = currentIndex + 1;

    if (shuffle && currentQueue.length > 1) {
        do {
            index = Math.floor(Math.random() * currentQueue.length);
        } while (index === currentIndex);
    }

    if (index >= currentQueue.length) {
        if (automatic) {
            setStatus("Queue finished.");
            return;
        }

        index = 0;
    }

    currentIndex = index;
    playSong(currentQueue[index]);
}

function previousSong() {
    if (!currentQueue.length) {
        return;
    }

    if (playerReady && activeVideoId && player.getCurrentTime() > 3) {
        player.seekTo(0, true);
        return;
    }

    currentIndex = Math.max(0, currentIndex - 1);

    playSong(currentQueue[currentIndex]);
}

function isLiked(song) {
    return !!song && likedSongs.some(item => item.id === song.id);
}

function toggleLike(song) {
    if (!song) {
        return;
    }

    if (isLiked(song)) {
        likedSongs = likedSongs.filter(item => item.id !== song.id);
        showToast("Removed from Liked Songs");
    } else {
        likedSongs.unshift(song);
        showToast("Added to Liked Songs");
    }

    saveLibrary();
    renderSidebar();
    updateLikeButton();

    if (currentPage === "liked") {
        renderSongs("Liked Songs", likedSongs);
    } else {
        updateSongRows();
    }
}

function updateLikeButton() {
    $(".like-button").classList.toggle("selected", isLiked(currentSong));
}

function updateTrackInformation() {
    $("#current-title").textContent = currentSong?.title || "No song selected";
    $("#current-artist").textContent = currentSong?.artist || "Choose something to listen to";
    $("#current-artwork").innerHTML = artworkHTML(currentSong);

    const link = $("#store-link");
    const storeURL = safeURL(currentSong?.storeURL);

    link.hidden = !storeURL;

    if (storeURL) {
        link.href = storeURL;
    } else {
        link.removeAttribute("href");
    }

    updateLikeButton();
    updateSongRows();
}

function updateSongRows() {
    $$(".song-row").forEach(row => {
        const song = displayedSongs.find(item => item.id === row.dataset.id);

        if (!song) {
            return;
        }

        row.classList.toggle("playing", currentSong?.id === song.id);
        row.querySelector(".song-like").classList.toggle("liked", isLiked(song));
    });
}

function updateSlider(slider) {
    const percentage = Number(slider.value) / Math.max(1, Number(slider.max)) * 100;

    slider.style.background = `linear-gradient(to right, var(--accent-bright) ${percentage}%, #244554 ${percentage}%)`;
}

function updateProgress() {
    if (!playerReady || !activeVideoId) {
        return;
    }

    const duration = player.getDuration() || 0;
    const position = player.getCurrentTime() || 0;

    if (!seeking) {
        progress.max = Math.max(1, duration);
        progress.value = position;

        $("#current-time").textContent = formatTime(position);
    }

    $("#total-time").textContent = formatTime(duration);

    updateSlider(progress);
}

function renderSongs(title, songs, description = "") {
    displayedSongs = [...songs];

    content.innerHTML = `<h1 class="page-title">${escapeHTML(title)}</h1><p class="page-description">${escapeHTML(description || `${songs.length} songs`)}</p><div class="search-results"></div>`;

    const list = $(".search-results");

    if (!songs.length) {
        list.innerHTML = `<div class="empty-state"><i class="icon icon-music"></i><h2>Nothing here yet</h2><p>Search for songs to start listening.</p></div>`;
        return;
    }

    songs.forEach((song, index) => {
        const row = document.createElement("div");

        row.className = "song-row";
        row.dataset.id = song.id;
        row.tabIndex = 0;

        row.innerHTML = `<span class="song-number">${index + 1}</span><div class="song-details">${artworkHTML(song)}<div class="song-text"><strong>${escapeHTML(song.title)}</strong><span>${escapeHTML(song.artist)}</span></div></div><span class="song-album">${escapeHTML(song.album)}</span><span class="song-duration">${formatTime(song.duration)}</span><button class="icon-button song-like" aria-label="Like song"><i class="icon icon-heart"></i></button><button class="icon-button add-button" aria-label="Add to playlist"><i class="icon icon-plus"></i></button>`;

        row.addEventListener("click", () => playSong(song, songs));

        row.addEventListener("keydown", event => {
            if (event.target === row && event.key === "Enter") {
                playSong(song, songs);
            }
        });

        row.querySelector(".song-like").onclick = event => {
            event.stopPropagation();
            toggleLike(song);
        };

        row.querySelector(".add-button").onclick = event => {
            event.stopPropagation();
            openPlaylistPicker(song);
        };

        list.appendChild(row);
    });

    updateSongRows();
}

function createCard(title, description, song, action, icon = "music") {
    const card = document.createElement("article");

    card.className = "music-card";

    card.innerHTML = `<div class="card-cover">${artworkHTML(song, icon)}<button class="card-play" aria-label="Open ${escapeHTML(title)}"><i class="icon icon-play"></i></button></div><h3>${escapeHTML(title)}</h3><p>${escapeHTML(description)}</p>`;

    card.addEventListener("click", action);

    return card;
}

function renderHome() {
    displayedSongs = [...recentSongs];

    content.innerHTML = `<section class="hero"><div class="hero-content"><div class="hero-logo"><svg viewBox="0 0 80 80"><path d="M40 0 Q45 30 80 40 Q45 47 40 80 Q34 48 0 40 Q34 31 40 0Z"/></svg><span>nova</span></div><p>A universe of sound.</p></div></section><section class="music-section"><div class="section-header"><h2>Explore music</h2><button class="see-all" id="explore-all">See all <i class="icon icon-chevron-right"></i></button></div><div class="card-grid" id="explore-grid"></div></section><section class="music-section"><div class="section-header"><h2>Recently played</h2><button class="see-all" id="recent-all">See all <i class="icon icon-chevron-right"></i></button></div><div class="card-grid" id="recent-grid"></div></section>`;

    const mixes = [
        { name: "Vocal Synth", query: "Vocaloid", description: "Digital voices and melodies", icon: "mic" },
        { name: "Electronic", query: "Electronic", description: "Electronic discoveries", icon: "audio-waveform" },
        { name: "On Repeat", page: "recent", description: "Your listening history", icon: "repeat" },
        { name: "Hip-Hop", query: "Hip Hop", description: "Beats and rhythms", icon: "headphones" },
        { name: "Discover", query: "Indie", description: "Find something different", icon: "compass" },
        { name: "Nova Picks", query: "Synthesizer V", description: "Explore vocal synth music", icon: "sparkles" }
    ];

    mixes.forEach(mix => {
        const card = createCard(mix.name, mix.description, null, () => {
            if (mix.page) {
                navigate(mix.page);
            } else {
                navigate("search", mix.query);
            }
        }, mix.icon);

        $("#explore-grid").appendChild(card);
    });

    if (!recentSongs.length) {
        $("#recent-grid").innerHTML = `<p class="page-description">Songs you listen to will appear here.</p>`;
    }

    recentSongs.slice(0, 6).forEach(song => {
        $("#recent-grid").appendChild(createCard(song.title, song.artist, song, () => playSong(song, recentSongs)));
    });

    $("#explore-all").onclick = () => {
        navigate("search");
        searchInput.focus();
    };

    $("#recent-all").onclick = () => navigate("recent");
}

function renderSidebar() {
    const list = $(".playlist-list");

    list.innerHTML = "";

    const items = [{ name: "Liked Songs", songs: likedSongs, page: "liked", icon: "heart" }, ...playlists.map(playlist => ({ ...playlist, page: "playlist", icon: "music" }))];

    items.forEach(item => {
        const button = document.createElement("button");

        button.className = "playlist";

        button.innerHTML = `${artworkHTML(item.songs.find(song => song.artwork), item.icon)}<div class="playlist-info"><strong>${escapeHTML(item.name)}</strong><span>${item.songs.length} songs</span></div>`;

        button.onclick = () => navigate(item.page, item.id || null);

        list.appendChild(button);
    });
}

function renderLibrary() {
    displayedSongs = [];

    content.innerHTML = `<div class="section-header"><h1 class="page-title">Your Library</h1><button class="primary-button" id="new-playlist">Create playlist</button></div><div class="card-grid" id="library-grid"></div>`;

    const items = [{ name: "Liked Songs", songs: likedSongs, page: "liked", icon: "heart" }, ...playlists.map(playlist => ({ ...playlist, page: "playlist", icon: "music" }))];

    items.forEach(item => {
        const card = createCard(item.name, `${item.songs.length} songs`, item.songs.find(song => song.artwork), () => navigate(item.page, item.id || null), item.icon);

        $("#library-grid").appendChild(card);
    });

    $("#new-playlist").onclick = () => createPlaylist();
}

function navigate(page, data = null, recordHistory = true) {
    if (recordHistory && (currentPage !== page || currentData !== data)) {
        pageHistory.push({ page: currentPage, data: currentData });
        forwardHistory = [];
    }

    currentPage = page;
    currentData = data;

    searchRequest++;
    clearTimeout(searchTimer);

    $$(".nav-button").forEach(button => {
        button.classList.toggle("active", button.dataset.page === page);
    });

    if (page === "home") {
        renderHome();
    } else if (page === "search") {
        searchInput.value = data || "";

        if (data) {
            performSearch(data);
        } else {
            displayedSongs = [];
            emptyState("Find your next favorite song", "Search for an artist, song or album.", "search");
        }
    } else if (page === "library") {
        renderLibrary();
    } else if (page === "liked") {
        renderSongs("Liked Songs", likedSongs);
    } else if (page === "recent") {
        renderSongs("Recently played", recentSongs);
    } else if (page === "queue") {
        renderSongs("Play queue", currentQueue);
    } else if (page === "playlist") {
        const playlist = playlists.find(item => item.id === data);

        if (playlist) {
            renderSongs(playlist.name, playlist.songs);
        } else {
            emptyState("Playlist not found", "This playlist may no longer exist.");
        }
    }

    content.scrollTop = 0;
}

async function performSearch(query) {
    const request = ++searchRequest;

    displayedSongs = [];
    loading();

    try {
        const songs = await searchITunes(query);

        if (request !== searchRequest || currentPage !== "search") {
            return;
        }

        renderSongs(`Results for "${query}"`, songs);
    } catch (error) {
        if (request === searchRequest) {
            emptyState("Search failed", error.message, "circle-alert");
        }
    }
}

function openDialog(title, body) {
    $(".nova-dialog")?.remove();

    const dialog = document.createElement("div");

    dialog.className = "nova-dialog";

    dialog.innerHTML = `<div class="dialog-content" role="dialog" aria-modal="true"><h2>${escapeHTML(title)}</h2>${body}</div>`;

    dialog.onclick = event => {
        if (event.target === dialog) {
            dialog.remove();
        }
    };

    document.body.appendChild(dialog);

    return dialog;
}

function createPlaylist(song = null) {
    const dialog = openDialog("Create playlist", `<input id="playlist-name" placeholder="Playlist name" maxlength="60"><div class="dialog-actions"><button class="secondary-button" id="cancel-dialog">Cancel</button><button class="primary-button" id="confirm-dialog">Create</button></div>`);

    const input = dialog.querySelector("#playlist-name");

    input.focus();

    const confirm = () => {
        const name = input.value.trim();

        if (!name) {
            return;
        }

        const playlist = { id: crypto.randomUUID(), name, songs: song ? [song] : [] };

        playlists.push(playlist);

        saveLibrary();
        renderSidebar();

        dialog.remove();

        showToast(`Created "${name}"`);

        if (!song) {
            navigate("playlist", playlist.id);
        }
    };

    dialog.querySelector("#cancel-dialog").onclick = () => dialog.remove();
    dialog.querySelector("#confirm-dialog").onclick = confirm;

    input.addEventListener("keydown", event => {
        if (event.key === "Enter") {
            confirm();
        }
    });
}

function openPlaylistPicker(song) {
    if (!playlists.length) {
        createPlaylist(song);
        return;
    }

    const dialog = openDialog("Add to playlist", `<div id="playlist-options"></div><div class="dialog-actions"><button class="secondary-button" id="cancel-dialog">Cancel</button><button class="primary-button" id="create-dialog">New playlist</button></div>`);

    playlists.forEach(playlist => {
        const button = document.createElement("button");

        button.className = "playlist-option";
        button.textContent = playlist.name;

        button.onclick = () => {
            if (playlist.songs.some(item => item.id === song.id)) {
                showToast("Song is already in this playlist.");
            } else {
                playlist.songs.push(song);

                saveLibrary();
                renderSidebar();

                showToast(`Added to ${playlist.name}`);

                if (currentPage === "playlist" && currentData === playlist.id) {
                    renderSongs(playlist.name, playlist.songs);
                }
            }

            dialog.remove();
        };

        dialog.querySelector("#playlist-options").appendChild(button);
    });

    dialog.querySelector("#cancel-dialog").onclick = () => dialog.remove();

    dialog.querySelector("#create-dialog").onclick = () => {
        dialog.remove();
        createPlaylist(song);
    };
}

function chooseVideoSource() {
    if (!videoCandidates.length) {
        showToast("Choose a song first.");
        return;
    }

    const dialog = openDialog("Choose YouTube video", `<div id="video-options"></div><div class="dialog-actions"><button class="secondary-button" id="cancel-dialog">Cancel</button></div>`);

    videoCandidates.forEach((video, index) => {
        const button = document.createElement("button");

        button.className = "playlist-option";
        button.textContent = `${video.title} — ${video.channel}`;

        button.onclick = () => {
            candidateIndex = index;
            loadCandidate();
            dialog.remove();
        };

        dialog.querySelector("#video-options").appendChild(button);
    });

    dialog.querySelector("#cancel-dialog").onclick = () => dialog.remove();
}

function initializeControls() {
    $$(".nav-button").forEach(button => {
        button.onclick = () => {
            navigate(button.dataset.page);

            if (button.dataset.page === "search") {
                searchInput.focus();
            }
        };
    });

    $(".logo").onclick = event => {
        event.preventDefault();
        navigate("home");
    };

    $("#create-playlist").onclick = () => createPlaylist();
    $("#change-source").onclick = chooseVideoSource;

    searchInput.addEventListener("input", () => {
        clearTimeout(searchTimer);
        searchRequest++;

        const query = searchInput.value.trim();

        searchTimer = setTimeout(() => {
            navigate("search", query, currentPage !== "search");
        }, 700);
    });

    searchInput.addEventListener("keydown", event => {
        if (event.key === "Enter") {
            clearTimeout(searchTimer);
            navigate("search", searchInput.value.trim(), currentPage !== "search");
        }
    });

    $("#play-button").onclick = togglePlayback;
    $("#next-button").onclick = () => nextSong();
    $("#previous-button").onclick = previousSong;
    $("#queue-button").onclick = () => navigate("queue");
    $(".like-button").onclick = () => toggleLike(currentSong);

    $("#shuffle-button").classList.toggle("selected", shuffle);
    $("#repeat-button").classList.toggle("selected", repeat);

    $("#shuffle-button").onclick = () => {
        shuffle = !shuffle;

        $("#shuffle-button").classList.toggle("selected", shuffle);

        saveLibrary();
        showToast(`Shuffle ${shuffle ? "enabled" : "disabled"}`);
    };

    $("#repeat-button").onclick = () => {
        repeat = !repeat;

        $("#repeat-button").classList.toggle("selected", repeat);

        saveLibrary();
        showToast(`Repeat ${repeat ? "enabled" : "disabled"}`);
    };

    progress.addEventListener("input", () => {
        seeking = true;

        $("#current-time").textContent = formatTime(progress.value);

        updateSlider(progress);
    });

    progress.addEventListener("change", () => {
        if (playerReady && activeVideoId) {
            player.seekTo(Number(progress.value), true);
        }

        seeking = false;
    });

    volumeSlider.value = volume;

    volumeSlider.addEventListener("input", () => {
        volume = Number(volumeSlider.value);
        muted = false;

        if (playerReady) {
            player.setVolume(volume);
            player.unMute();
        }

        $("#mute-button").innerHTML = `<i class="icon icon-volume-2"></i>`;

        updateSlider(volumeSlider);
        saveLibrary();
    });

    $("#mute-button").onclick = () => {
        if (!playerReady) {
            return;
        }

        muted = !muted;

        if (muted) {
            player.mute();
        } else {
            player.unMute();
        }

        $("#mute-button").innerHTML = `<i class="icon icon-${muted ? "volume-x" : "volume-2"}"></i>`;
    };

    $("#fullscreen-button").onclick = () => {
        if (!playerReady) {
            return;
        }

        const iframe = player.getIframe();

        if (iframe.requestFullscreen) {
            iframe.requestFullscreen().catch(() => showToast("Fullscreen is unavailable."));
        }
    };

    $("#back-button").onclick = () => {
        const previous = pageHistory.pop();

        if (previous) {
            forwardHistory.push({ page: currentPage, data: currentData });
            navigate(previous.page, previous.data, false);
        }
    };

    $("#forward-button").onclick = () => {
        const next = forwardHistory.pop();

        if (next) {
            pageHistory.push({ page: currentPage, data: currentData });
            navigate(next.page, next.data, false);
        }
    };

    $(".profile-button").onclick = () => {
        const dialog = openDialog("Your profile", `<p class="page-description">Your Nova library is saved locally on this device.</p><p>${likedSongs.length} liked songs</p><p>${playlists.length} playlists</p><p>${recentSongs.length} recently played songs</p><div class="dialog-actions"><button class="secondary-button" id="close-profile">Close</button></div>`);

        dialog.querySelector("#close-profile").onclick = () => dialog.remove();
    };

    document.addEventListener("keydown", event => {
        if (event.key === "Escape") {
            $(".nova-dialog")?.remove();
        }

        if (["INPUT", "TEXTAREA", "BUTTON", "A"].includes(document.activeElement.tagName) || $(".nova-dialog")) {
            return;
        }

        if (event.code === "Space") {
            event.preventDefault();
            togglePlayback();
        }

        if (event.code === "ArrowRight" && playerReady && activeVideoId) {
            player.seekTo(Math.min(player.getDuration(), player.getCurrentTime() + 5), true);
        }

        if (event.code === "ArrowLeft" && playerReady && activeVideoId) {
            player.seekTo(Math.max(0, player.getCurrentTime() - 5), true);
        }
    });
}

function initialize() {
    initializeControls();
    initializeYouTube();

    renderSidebar();
    renderHome();
    updateTrackInformation();
    updateSlider(progress);
    updateSlider(volumeSlider);

    restoreArtwork();

    setInterval(updateProgress, 250);
}

initialize();