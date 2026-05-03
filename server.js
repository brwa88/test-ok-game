const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const { OAuth2Client } = require('google-auth-library');
const bcrypt = require('bcrypt');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// --- PASTE YOUR GOOGLE CLIENT ID HERE ---
const GOOGLE_CLIENT_ID = "33656037970-ch27rc46c37tpe3sdrc3bifojm200g7q.apps.googleusercontent.com";
const googleClient = new OAuth2Client(GOOGLE_CLIENT_ID);

app.use(express.static(path.join(__dirname, 'public')));

// Database setup
const db = new sqlite3.Database('./game_data.db');
db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, password TEXT, wins INTEGER DEFAULT 0, credits INTEGER DEFAULT 0, picture TEXT, frame TEXT DEFAULT 'none')`);
    db.run(`CREATE TABLE IF NOT EXISTS friends (user1 TEXT, user2 TEXT)`);
});

const colors = ['Red', 'Blue', 'Black', 'Yellow'];
function createOkeyDeck() {
    let deck = [];
    for(let i=0; i<2; i++) for(let c of colors) for(let n=1; n<=13; n++) deck.push({id: Math.random().toString(36).substring(2,9), color: c, value: n, isFalseJoker: false});
    deck.push({id: Math.random().toString(36).substring(2,9), color: 'None', value: 'False Joker', isFalseJoker: true});
    deck.push({id: Math.random().toString(36).substring(2,9), color: 'None', value: 'False Joker', isFalseJoker: true});
    return deck;
}
function shuffleDeck(deck) { for (let i = deck.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [deck[i], deck[j]] = [deck[j], deck[i]]; } return deck; }

const rooms = {};
const onlineUsers = {}; // Maps username to socket
const kurdishBotNames = ['Ahmed', 'Rawa', 'Soran', 'Hawkar', 'Hama', 'Rebwar', 'Bamo', 'Zhyar', 'Aram', 'Kawa'];

io.on('connection', (socket) => {
    
    // --- AUTHENTICATION ---
    socket.on('register_normal', async (data) => {
        const { username, password } = data;
        if (!username || !password) return socket.emit('auth_error', 'Missing fields.');
        db.get("SELECT * FROM users WHERE username = ?", [username], async (err, row) => {
            if (row) return socket.emit('auth_error', 'Username already exists.');
            const hashedPassword = await bcrypt.hash(password, 10);
            const defaultPic = `https://api.dicebear.com/7.x/bottts/svg?seed=${username}`;
            db.run("INSERT INTO users (username, password, wins, credits, picture, frame) VALUES (?, ?, 0, 0, ?, 'none')", [username, hashedPassword, defaultPic], () => loginUser(socket, username));
        });
    });

    socket.on('login_normal', async (data) => {
        const { username, password } = data;
        db.get("SELECT * FROM users WHERE username = ?", [username], async (err, row) => {
            if (!row || !row.password) return socket.emit('auth_error', 'Invalid login.');
            const isMatch = await bcrypt.compare(password, row.password);
            if (isMatch) loginUser(socket, username); else socket.emit('auth_error', 'Incorrect password.');
        });
    });
    
    socket.on('google_login', async (credential) => {
        try {
            const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: GOOGLE_CLIENT_ID });
            const payload = ticket.getPayload();
            db.get("SELECT * FROM users WHERE username = ?", [payload.name], (err, row) => {
                if (!row) db.run("INSERT INTO users (username, wins, credits, picture, frame) VALUES (?, 0, 0, ?, 'none')", [payload.name, payload.picture], () => loginUser(socket, payload.name));
                else loginUser(socket, payload.name);
            });
        } catch (error) { socket.emit('auth_error', 'Google Login Failed.'); }
    });

    function loginUser(socket, username) {
        db.get("SELECT username, wins, credits, picture, frame FROM users WHERE username = ?", [username], (err, row) => {
            socket.profile = row; 
            onlineUsers[username] = socket; // Track online status
            socket.join('lobby'); 
            socket.emit('login_success', row); 
            broadcastPresence();
        });
    }

    // --- FRIENDS & RANKING ---
    socket.on('get_ranking', () => {
        db.all("SELECT username, wins, picture, frame FROM users ORDER BY wins DESC LIMIT 10", [], (err, rows) => {
            socket.emit('ranking_data', rows || []);
        });
    });

    socket.on('get_friends', () => sendFriendsList(socket));

    socket.on('add_friend', (friendUsername) => {
        if (!socket.profile) return;
        if (friendUsername === socket.profile.username) return socket.emit('message', "You cannot add yourself.");
        
        db.get("SELECT username FROM users WHERE username = ?", [friendUsername], (err, row) => {
            if (!row) return socket.emit('message', "User not found.");
            db.get("SELECT * FROM friends WHERE (user1 = ? AND user2 = ?) OR (user1 = ? AND user2 = ?)", 
            [socket.profile.username, friendUsername, friendUsername, socket.profile.username], (err, fRow) => {
                if (fRow) return socket.emit('message', "Already friends!");
                db.run("INSERT INTO friends (user1, user2) VALUES (?, ?)", [socket.profile.username, friendUsername], () => {
                    socket.emit('message', `Added ${friendUsername} as a friend!`);
                    sendFriendsList(socket);
                    if (onlineUsers[friendUsername]) sendFriendsList(onlineUsers[friendUsername]);
                });
            });
        });
    });

    function sendFriendsList(targetSocket) {
        if (!targetSocket || !targetSocket.profile) return;
        const username = targetSocket.profile.username;
        db.all("SELECT user1, user2 FROM friends WHERE user1 = ? OR user2 = ?", [username, username], (err, rows) => {
            if (err) return;
            let friendNames = rows.map(r => r.user1 === username ? r.user2 : r.user1);
            let friendsData = friendNames.map(f => ({ username: f, isOnline: !!onlineUsers[f] }));
            targetSocket.emit('friends_list', friendsData);
        });
    }

    function broadcastPresence() {
        Object.values(onlineUsers).forEach(s => sendFriendsList(s));
    }

    // --- INVITES ---
    socket.on('invite_friend', (data) => {
        if (!socket.profile) return;
        const { friendUsername, mode } = data;
        const friendSocket = onlineUsers[friendUsername];
        if (!friendSocket) return socket.emit('message', "Friend is currently offline.");

        // If inviter isn't in a waiting room, create one
        if (!socket.roomId || !rooms[socket.roomId] || rooms[socket.roomId].started) {
            let availableRoomId = 'room_' + Math.random().toString(36).substr(2, 6);
            rooms[availableRoomId] = { 
                id: availableRoomId, mode: mode, players: [], hands: {}, discardPiles: {}, deck: [], board: [], openedPlayers: {}, indicatorTile: null, okeyTile: null, turnIndex: 0, started: false, hasDrawn: false, timeoutId: null, botActive: false 
            };
            rooms[availableRoomId].timeoutId = setTimeout(() => fillWithBotsAndStart(availableRoomId), 20000);
            joinRoom(socket, availableRoomId);
        }
        
        friendSocket.emit('receive_invite', { from: socket.profile.username, roomId: socket.roomId, mode: mode });
        socket.emit('message', `Invite sent to ${friendUsername}!`);
    });

    socket.on('accept_invite', (roomId) => {
        if (!socket.profile) return;
        if (rooms[roomId] && !rooms[roomId].started && rooms[roomId].players.length < 4) {
            if (socket.roomId && rooms[socket.roomId]) {
                // Remove from old room if exists
                rooms[socket.roomId].players = rooms[socket.roomId].players.filter(p => p.id !== socket.id);
            }
            joinRoom(socket, roomId);
        } else {
            socket.emit('message', "Room is full or game has already started.");
            socket.emit('force_lobby');
        }
    });

    // --- MARKET ---
    socket.on('buy_frame', (frameId, cost) => {
        db.get("SELECT credits FROM users WHERE username = ?", [socket.profile.username], (err, row) => {
            if (row && row.credits >= cost) {
                db.run("UPDATE users SET credits = credits - ?, frame = ? WHERE username = ?", [cost, frameId, socket.profile.username], () => {
                    socket.profile.credits -= cost; socket.profile.frame = frameId; socket.emit('profile_update', socket.profile); socket.emit('message', `Equipped ${frameId}!`);
                });
            } else { socket.emit('message', `Not enough credits! You need ${cost}.`); }
        });
    });

    // --- MATCHMAKING & GAME LOGIC ---
    socket.on('search_game', (mode) => {
        if (!socket.profile) return;
        let availableRoomId = Object.keys(rooms).find(id => rooms[id].players.length < 4 && !rooms[id].started && rooms[id].mode === mode);
        
        if (!availableRoomId) {
            availableRoomId = 'room_' + Math.random().toString(36).substr(2, 6);
            rooms[availableRoomId] = { 
                id: availableRoomId, mode: mode, players: [], hands: {}, discardPiles: {}, deck: [], board: [], openedPlayers: {}, indicatorTile: null, okeyTile: null, turnIndex: 0, started: false, hasDrawn: false, timeoutId: null, botActive: false 
            };
            rooms[availableRoomId].timeoutId = setTimeout(() => fillWithBotsAndStart(availableRoomId), 20000);
        }
        joinRoom(socket, availableRoomId);
    });

    socket.on('open_tiles', (tileIds) => {
        let r = rooms[socket.roomId];
        if (!r || !r.started || r.players[r.turnIndex].id !== socket.id) return;

        let hand = r.hands[socket.id];
        let selectedTiles = hand.filter(t => tileIds.includes(t.id));
        
        let points = 0;
        selectedTiles.forEach(t => {
            if (t.isFalseJoker) points += 0;
            else if (t.value >= 10 || t.value === 1) points += 10;
            else points += t.value;
        });

        if (points >= r.mode || r.openedPlayers[socket.id]) {
            r.openedPlayers[socket.id] = true; 
            r.hands[socket.id] = hand.filter(t => !tileIds.includes(t.id));
            r.board.push({ owner: socket.profile.username, tiles: selectedTiles });
            socket.emit('message', `Successfully opened with ${points} points!`);
            updateRoomState(r.id);
        } else {
            socket.emit('message', `Not enough points! Need ${r.mode}, selected ${points}.`);
        }
    });

    socket.on('declare_special_win', (type) => {
        let r = rooms[socket.roomId];
        if (r && r.started) {
            let creditsWon = type === 'Konkan' ? 50 : 100;
            db.run("UPDATE users SET wins = wins + 1, credits = credits + ? WHERE username = ?", [creditsWon, socket.profile.username], () => {
                socket.profile.wins += 1; socket.profile.credits += creditsWon; socket.emit('profile_update', socket.profile); 
                io.to(r.id).emit('game_over', `${socket.profile.username} WON WITH A ${type.toUpperCase()}! (+${creditsWon} Credits)`); 
                r.started = false; clearTimeout(r.timeoutId);
            });
        }
    });

    socket.on('draw_center', () => { let r = rooms[socket.roomId]; if (!r || !r.started || r.players[r.turnIndex].id !== socket.id || r.hasDrawn || r.deck.length === 0) return; r.hands[socket.id].push(r.deck.pop()); r.hasDrawn = true; updateRoomState(r.id); });
    socket.on('draw_discard', () => { let r = rooms[socket.roomId]; if (!r || !r.started || r.players[r.turnIndex].id !== socket.id || r.hasDrawn) return; let prevPlayer = r.players[r.turnIndex === 0 ? 3 : r.turnIndex - 1].id; if (r.discardPiles[prevPlayer].length > 0) { r.hands[socket.id].push(r.discardPiles[prevPlayer].pop()); r.hasDrawn = true; updateRoomState(r.id); } });
    socket.on('discard_tile', (tileId) => { let r = rooms[socket.roomId]; if (!r || !r.started || r.players[r.turnIndex].id !== socket.id || !r.hasDrawn) return; let tileIndex = r.hands[socket.id].findIndex(t => t.id === tileId); if (tileIndex !== -1) { r.discardPiles[socket.id].push(r.hands[socket.id].splice(tileIndex, 1)[0]); r.turnIndex = (r.turnIndex + 1) % 4; r.hasDrawn = false; updateRoomState(r.id); } });

    socket.on('disconnect', () => { 
        if (socket.profile) {
            delete onlineUsers[socket.profile.username];
            broadcastPresence();
        }
        let r = rooms[socket.roomId];
        if (r) {
            r.players = r.players.filter(p => p.id !== socket.id);
            if (r.started) { r.started = false; io.to(r.id).emit('game_over', `${socket.profile?.username} disconnected. Game aborted.`); }
            if (r.players.length === 0) { clearTimeout(r.timeoutId); delete rooms[r.id]; } 
            else if (!r.started) { io.to(r.id).emit('matchmaking_update', r.players.length); }
        }
    });
});

function joinRoom(socket, roomId) {
    let r = rooms[roomId]; 
    r.players.push({ id: socket.id, profile: socket.profile, isBot: false });
    r.hands[socket.id] = []; r.discardPiles[socket.id] = [];
    socket.leave('lobby'); socket.join(roomId); socket.roomId = roomId;
    io.to(roomId).emit('matchmaking_update', r.players.length); 
    if (r.players.length === 4) { clearTimeout(r.timeoutId); startGame(roomId); }
}

function fillWithBotsAndStart(roomId) {
    let r = rooms[roomId]; if (!r || r.started) return;
    
    let availableNames = [...kurdishBotNames];
    shuffleDeck(availableNames); 

    while(r.players.length < 4) {
        let botId = 'bot_' + Math.random().toString(36).substr(2, 6);
        let botName = availableNames.pop(); 
        r.players.push({ id: botId, profile: { username: botName, picture: `https://api.dicebear.com/7.x/bottts/svg?seed=${botId}`, frame: 'none' }, isBot: true });
        r.hands[botId] = []; r.discardPiles[botId] = [];
    }
    startGame(roomId);
}

function startGame(roomId) {
    let r = rooms[roomId]; r.started = true; r.deck = shuffleDeck(createOkeyDeck());
    r.indicatorTile = r.deck.pop();
    if (!r.indicatorTile.isFalseJoker) r.okeyTile = { color: r.indicatorTile.color, value: r.indicatorTile.value === 13 ? 1 : r.indicatorTile.value + 1 };
    
    r.players.forEach((p, i) => r.hands[p.id] = r.deck.splice(0, i === 0 ? 22 : 21));
    r.turnIndex = 0; r.hasDrawn = true; 
    io.to(roomId).emit('game_started', { indicator: r.indicatorTile, okey: r.okeyTile, mode: r.mode });
    updateRoomState(roomId);
}

function updateRoomState(roomId) {
    let r = rooms[roomId]; if (!r) return;
    let playerVisuals = r.players.map(p => ({ username: p.profile.username, picture: p.profile.picture, frame: p.profile.frame, isTurn: r.started && r.players[r.turnIndex] ? r.players[r.turnIndex].id === p.id : false }));

    r.players.forEach((player) => {
        if (player.isBot) return; 
        let pIndex = r.players.findIndex(p => p.id === player.id);
        let prevPlayerIndex = pIndex === 0 ? 3 : pIndex - 1;
        let prevPile = r.players[prevPlayerIndex] ? r.discardPiles[r.players[prevPlayerIndex].id] : [];

        io.to(player.id).emit('update_state', {
            hand: r.hands[player.id], board: r.board, 
            isYourTurn: r.started && r.players[r.turnIndex] ? r.players[r.turnIndex].id === player.id : false,
            hasDrawn: r.hasDrawn, topDiscard: prevPile.length > 0 ? prevPile[prevPile.length - 1] : null, 
            deckCount: r.deck.length, allPlayers: playerVisuals, okeyTile: r.okeyTile
        });
    });

    let currentPlayer = r.players[r.turnIndex];
    if (r.started && currentPlayer.isBot && !r.botActive) {
        r.botActive = true; 
        handleBotTurn(roomId, currentPlayer.id);
    }
}

function handleBotTurn(roomId, botId) {
    let r = rooms[roomId];
    setTimeout(() => {
        if (!r || !r.started) return;
        if (!r.hasDrawn && r.deck.length > 0) {
            r.hands[botId].push(r.deck.pop()); 
            r.hasDrawn = true; 
            updateRoomState(roomId);
        }
        setTimeout(() => {
            if (!r || !r.started) return;
            let hand = r.hands[botId];
            if (hand.length > 0) {
                let randomTileIndex = Math.floor(Math.random() * hand.length);
                r.discardPiles[botId].push(hand.splice(randomTileIndex, 1)[0]);
            }
            r.turnIndex = (r.turnIndex + 1) % 4;
            r.hasDrawn = false; 
            r.botActive = false; 
            updateRoomState(roomId); 
        }, 1500);
    }, 1500);
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));