# DispatchAI Frontend

## Overview

The DispatchAI frontend is a **real-time 911 dispatch co-pilot dashboard** that visualizes the AI-driven emergency response pipeline. This implementation showcases:

- **Live call transcription** with keyword highlighting
- **Real-time incident report generation** with AI-powered narrative writing
- **Action approval queue** for dispatcher oversight of AI decisions  
- **Pipeline phase tracking** (Intake → Triage → Assign → Dispatch → En Route → On Scene → Close)
- **Event feed** showing all system and agent activities
- **Unit management** displaying responding units and their status

## File Structure

### `dispatcher-dashboard.html` (511 lines)
The main HTML file containing:
- **HTML Structure** - Dashboard layout with header, pipeline, stats bar, and three-panel main view
- **CSS Styling** - Dark theme with color-coded pipeline phases, animations, and responsive panels
- **DOM Elements** - All required IDs and structure for the JavaScript to manipulate

The HTML is completely separate from logic, making it easy to style or restructure without touching JavaScript.

### `frontend.js` (1007 lines)
The complete application logic organized into modules:

#### **Utilities** (20 lines)
- `pad2()` - Zero-pad numbers for time display
- `nowTs()` - Get current time in HH:MM:SS format
- `esc()` - HTML escape special characters

#### **State Management** (50 lines)
- Global state for call lifecycle, phases, and UI state
- Keywords for transcription highlighting (danger, warnings, locations, info)

#### **Text Highlighting & Formatting** (30 lines)
- `highlightText()` - Color-codes keywords in transcription based on context

#### **Pipeline Phase Management** (20 lines)
- `setPhase()` - Updates active pipeline phase with visual indicators

#### **Event Feed** (20 lines)
- `addEvent()` - Logs system/agent events with timestamps and phase coloring

#### **Transcription Display** (40 lines)
- `addTranscript()` - Adds caller/dispatcher dialogue with keyword highlighting
- `addAiNote()` - Shows AI observations inline with transcription
- `callOffset()` - Calculates elapsed time since call started

#### **Incident Report Generation** (150 lines)
- `report` - State object for incident data
- `renderReport()` - Renders live incident report with sections
- `setReportField()` - Updates report fields (location, priority, type, etc.)
- `addUnit()` / `updateUnit()` - Manages responding units
- `addSuspect()` - Adds suspect descriptions
- `typeNarrative()` - Animates narrative writing with typewriter effect

#### **Action Approval Queue** (100 lines)
- `proposeAction()` - Creates action card with details and auto-timeout
- `resolveAction()` - Dispatcher approves/denies actions
- `updatePendingCount()` - Shows count of pending approvals

#### **Stats Bar** (30 lines)
- `setStats()` - Updates incident statistics (priority, location, units, etc.)

#### **Call Timer** (30 lines)
- `startTimer()` - Begins call duration tracking and activates recording indicator
- `stopTimer()` - Ends call and shows ENDED status

#### **Notifications** (10 lines)
- `showToast()` - Displays toast notifications with 5.1s auto-dismiss

#### **Demo Scenario** (500 lines)
- `runScenario()` - Full demo execution with:
  - 48-second armed robbery scenario
  - Timed transcript exchanges
  - AI triage and priority determination
  - Action proposals (dispatch, backup, BOLO)
  - Dynamic unit updates
  - Report narrative generation
  - Scene events and escalations

#### **UI Reset & Initialization** (100 lines)
- `resetUI()` - Clears all UI elements and state
- `restartScenario()` - Resets and replays the demo
- `DOMContentLoaded` handler - Initializes start button styling

## Key Features

### 1. **Keyword Highlighting**
Transcribed text automatically highlights:
- **Danger keywords** (red): armed, gun, weapon, robbery, shooting, knife, hostage
- **Warning keywords** (orange): running, fleeing, fled, escape, directions
- **Location keywords** (purple): addresses, landmarks
- **Info keywords** (blue): descriptions, counts, demographics

### 2. **Real-Time Report Writing**
The incident report updates in real-time with:
- Caller information
- Location and incident type
- Priority level with color coding
- Suspect descriptions
- Responding units with status
- AI-generated narrative that types out character-by-character

### 3. **Action Approval System**
Dispatcher must approve/deny AI decisions:
- Each action shows reasoning
- Auto-approves after configurable timeout (8-10 seconds)
- Maintains decision history
- Triggers cascading actions upon approval

### 4. **Phase-Based Pipeline**
Color-coded pipeline phases show progression:
- **INTAKE** (Blue) - Call received, location extraction
- **TRIAGE** (Orange) - Priority determination
- **ASSIGN** (Purple) - Unit selection
- **DISPATCH** (Green) - Units dispatched
- **EN ROUTE** (Teal) - Units traveling  
- **ON SCENE** (Yellow) - Units arrived
- **CLOSE** (Gray) - Incident closed

### 5. **Event Feed**
Real-time log of all system activities with:
- Timestamp for each event
- Phase indicator with color coding
- Descriptive text with status indicators (✓ success, ✗ error, ⚠ warning)

## Demo Scenario Flow

The included demo simulates a **real armed robbery call**:

1. **t=0.8s** - Incoming 911 call from anonymous observer
2. **t=3.5s** - Caller reports armed robbery at pharmacy
3. **t=5s** - AI location extraction confirmed
4. **t=9.5s** - Priority P1 (IMMEDIATE) determined
5. **t=13.5s** - Action: Dispatch ALPHA-2 (closest armed unit)
6. **t=17s** - Request suspect descriptions
7. **t=19s** - AI captures suspect descriptions and logs BOLO criteria
8. **t=23.5s** - Narrative report begins typing
9. **t=26s** - Escalation: Suspect fleeing northbound
10. **t=27.5s** - Action: Issue BOLO to neighboring units
11. **t=33s** - ALPHA-2 arrives on scene
12. **t=40s** - BRAVO-3 backup unit arrives
13. **t=44s** - Report updated with scene resolution
14. **t=48s** - Call closed, incident active

## Browser Compatibility

The frontend uses:
- ES6 JavaScript (classes, arrow functions, template literals)
- CSS custom properties (CSS variables)
- `DOMContentLoaded` event
- Modern DOM APIs

Tested on:
- Chrome 90+
- Firefox 88+
- Safari 14+
- Edge 90+

## Integration with Backend

This frontend is designed to connect to a WebSocket-based backend that provides:

```javascript
// WebSocket message format (example)
{
  "type": "transcript",
  "speaker": "caller",
  "text": "...",
  "timestamp": "HH:MM:SS"
}

{
  "type": "action",
  "id": "act-123",
  "type": "DISPATCH_UNIT",
  "label": "...",
  "details": {...},
  "reason": "...",
  "autoDelay": 10000
}

{
  "type": "phase",
  "phase": "triage"
}
```

## Customization

### Adjust Keyword Highlighting
Edit arrays in `frontend.js`:
```javascript
const KW_DANGER = ['armed', 'gun', ...];
const KW_WARN = ['running', 'fleeing', ...];
```

### Modify Auto-Approval Timeout
In `proposeAction()`, change the `autoDelay` parameter (in milliseconds).

### Theme Colors
Edit CSS variables in `dispatcher-dashboard.html`:
```css
:root {
  --intake: #58a6ff;     /* Intake phase color */
  --danger: #f85149;     /* Emergency/danger color */
  --success: #3fb950;    /* Success/approval color */
  ...
}
```

### Scenario Timing
Edit `runScenario()` in `frontend.js` to adjust all `S(ms, fn)` timing values.

## Performance Notes

- All animations use CSS transitions and keyframes for GPU acceleration
- Event feed keeps DOM clean by prepending and limiting height
- Narrative typewriter effect uses `setTimeout` with 28ms delay
- No external dependencies - vanilla JavaScript only

## Testing

Open `dispatcher-dashboard.html` in a browser and click "▶ Start Demo" to run the full 48-second scenario. Approve or deny actions as they appear to see how the system responds to dispatcher decisions.
