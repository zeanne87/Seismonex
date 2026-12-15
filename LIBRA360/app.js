import { firebaseConfig, DB, FIELDS, SETTINGS }
  from "./firebase-config.js";

/* =========================================
   SEISMONEX - MAIN APPLICATION
   Firebase + MPU6050 + SW-420 + Piezo + USGS
========================================= */

const $ = selector => document.querySelector(selector);

const num = value => {
  if (value === null || value === undefined || value === "") {
    return NaN;
  }
  return Number(value);
};

const fmt = (value, decimals = 3) =>
  Number.isFinite(value) ? value.toFixed(decimals) : "—";

const safe = value =>
  value === undefined || value === null || value === ""
    ? "—"
    : String(value);

const escapeHtml = value =>
  String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[character]));

function getSaved(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function save(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function timeText(value) {
  let time = Number(value);

  if (Number.isFinite(time) && time > 0) {
    if (time < 1e12) time *= 1000;
    return new Date(time).toLocaleString();
  }

  const date = new Date(value);

  return Number.isNaN(date.getTime())
    ? "—"
    : date.toLocaleString();
}

function sensorTimestamp(value) {
  const numeric = num(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    return numeric < 1e12 ? numeric * 1000 : numeric;
  }

  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

/* =========================================
   APPLICATION STATE
========================================= */

let settings = getSaved("seismonex.settings", {
  location: "",
  lat: "",
  lon: "",
  warn: SETTINGS.warnG,
  crit: SETTINGS.critG,
  notify: true,
  calibration: null
});

let history = getSaved("seismonex.events", []);
let contacts = getSaved("seismonex.contacts", []);
let responseContacts = getSaved("seismonex.responseContacts", {});
let editingResponseContactId = null;

let latest = null;
let lastUpdate = 0;
let firebaseError = false;
let activeEventId = null;
let paused = false;
let calibrationSession = null;
let calibrationTimer = null;

let recoveredActiveEvents = false;
history.forEach(event => {
  if (event.startTime && !event.ended) {
    event.ended = true;
    event.interrupted = true;
    event.endTime ??= event.time;
    event.durationMs = Math.max(0, (event.endTime ?? event.startTime) - event.startTime);
    recoveredActiveEvents = true;
  }
});
if (recoveredActiveEvents) save("seismonex.events", history);

let motionChart = null;
let axisChart = null;
let lastUsgsFetch = 0;
const CHART_WINDOW_MS = 35 * 1000;
let chartSamples = [];
const MAX_CHART_HISTORY_MS = 2 * 60 * 1000;
let visibleChartSamples = 0;
let visibleAxisSamples = 0;

const pages = {
  dashboard: [
    "Dashboard",
    "Live sensor readings and earthquake reports"
  ],
  live: [
    "Sensor data",
    "Individual sensor outputs and movement"
  ],
  bmkg: [
    "Philippines Earthquake Update",
    "Recent catalog reports around the Philippines"
  ],
  alerts: [
    "Safety guide",
    "Be prepared. Know what to do before, during, and after an earthquake."
  ],
  history: [
    "Event history",
    "Recorded sensor warning and critical events"
  ],
  contacts: [
    "Emergency contacts",
    "Important hotlines and local response contacts"
  ],
  settings: [
    "Settings",
    "Configure monitoring and installation location"
  ]
};

/* =========================================
   UI HELPERS
========================================= */

function toast(message) {
  const element = $("#toast");

  if (!element) return;

  element.textContent = message;
  element.classList.add("show");

  setTimeout(() => {
    element.classList.remove("show");
  }, 2500);
}

function showBanner(message) {
  const element = $("#banner");

  if (!element) return;

  element.hidden = !message;
  element.textContent = message || "";
}

function setPill(selector, state, text) {
  const element = $(selector);

  if (!element) return;

  element.textContent = text;
  element.dataset.state = state;
}

function setDecision(name, state, text) {
  const dot = $(`#decision${name}Dot`);
  const label = $(`#decision${name}`);

  if (dot) dot.dataset.state = state;
  if (label) label.textContent = text;
}

/* =========================================
   CHARTS
========================================= */

function initCharts() {
  if (!window.Chart) {
    console.warn("Chart.js is not loaded.");
    return;
  }

  const dark =
    document.documentElement.dataset.theme === "dark";

  const tick = dark ? "#9ab2ce" : "#647a95";
  const grid = dark ? "#24435f" : "#d8e4f1";

  const baseOptions = {
    responsive: true,
    maintainAspectRatio: false,
    animation: false,
    parsing: false,

    interaction: {
      mode: "index",
      intersect: false
    },

    scales: {
      x: {
        type: "linear",
        title: {
          display: false,
          text: "Device timestamp",
          color: tick,
          font: {
            size: 10
          }
        },
        ticks: {
          color: tick,
          maxTicksLimit: 8,
          stepSize: 5000,
          padding: 8,
          callback: (value, index, ticks) => {
            const timestamp = new Date(Number(value));
            const previousTimestamp = index
              ? new Date(Number(ticks[index - 1].value))
              : null;
            const timeLabel = timestamp.toLocaleTimeString([], {
              hour: "numeric",
              minute: "2-digit",
              second: "2-digit"
            });

            if (
              !previousTimestamp ||
              previousTimestamp.toDateString() !== timestamp.toDateString()
            ) {
              return [
                timestamp.toLocaleDateString([], {
                  month: "short",
                  day: "numeric"
                }),
                timeLabel
              ];
            }

            return timeLabel;
          }
        },
        grid: {
          drawOnChartArea: false,
          color: grid
        }
      },

      y: {
        ticks: {
          color: tick,
          autoSkip: false,
          count: 6,
          padding: 12
        },
        grid: {
          color: grid
        }
      }
    },

    plugins: {
      decimation: {
        enabled: true,
        algorithm: "min-max",
        threshold: 2000
      },
      tooltip: {
        callbacks: {
          title: items => items.length
            ? new Date(items[0].parsed.x).toLocaleString()
            : ""
        }
      },
      legend: {
        display: true,
        position: "top",
        align: "center",
        labels: {
          color: tick,
          boxWidth: 30,
          boxHeight: 12,
          padding: 14
        }
      }
    }
  };

  const dataset = (label, color, axis = "y") => ({
    label,
    data: [],
    borderColor: color,
    backgroundColor: color,
    borderWidth: 2,
    tension: 0.4,
    pointRadius: 0,
    pointHoverRadius: 3,
    parsing: false,
    yAxisID: axis
  });

  motionChart?.destroy();
  axisChart?.destroy();

  const motionCanvas = $("#chartMotion");
  const axisCanvas = $("#chartAxes");

  if (motionCanvas) {
    motionChart = new Chart(motionCanvas, {
      type: "line",

      data: {
        labels: [],

        datasets: [
          dataset("Piezo raw value", "#17c7f1"),
          dataset(
            "Dynamic acceleration (g)",
            "#a57bff",
            "y1"
          )
        ]
      },

      options: {
        ...baseOptions,

        plugins: {
          ...baseOptions.plugins,
          legend: {
            ...baseOptions.plugins.legend,
            display: true
          }
        },

        scales: {
          ...baseOptions.scales,

          y1: {
            position: "right",

            grid: {
              drawOnChartArea: false
            },

            ticks: {
              color: tick,
              autoSkip: false,
              count: 6,
              padding: 12
            }
          }
        }
      }
    });
  }

  if (axisCanvas) {
    axisChart = new Chart(axisCanvas, {
      type: "line",

      data: {
        labels: [],

        datasets: [
          dataset("X (g)", "#168dff"),
          dataset("Y (g)", "#20d978"),
          dataset("Z (g)", "#a57bff")
        ]
      },

      options: baseOptions
    });
  }
}

function addChartSample(reading) {
  if (paused) return;

  // Use browser receive time for the live x-axis. Device timestamps may only
  // have one-second resolution or stay unchanged between sensor updates.
  const sampleTime = Number.isFinite(reading.receivedAt)
    ? reading.receivedAt
    : Date.now();
  if (!Number.isFinite(sampleTime)) return;

  chartSamples.push({
    time: sampleTime,
    piezo: Number.isFinite(reading.piezoValue) ? reading.piezoValue : null,
    dynamic: Number.isFinite(reading.dynamic) ? reading.dynamic : null,
    x: Number.isFinite(reading.x) ? reading.x : null,
    y: Number.isFinite(reading.y) ? reading.y : null,
    z: Number.isFinite(reading.z) ? reading.z : null
  });

  const oldestTime = sampleTime - MAX_CHART_HISTORY_MS;
  chartSamples = chartSamples.filter(sample => sample.time >= oldestTime);
  renderCharts();
}

function renderCharts(now = Date.now()) {
  const endTime = now;
  const startTime = endTime - CHART_WINDOW_MS;
  const samples = chartSamples
    .filter(sample => sample.time >= startTime && sample.time <= endTime)
    .sort((left, right) => left.time - right.time);
  updateEmptyTimeAxis(now);
  visibleChartSamples = samples.filter(sample =>
    Number.isFinite(sample.piezo) ||
    Number.isFinite(sample.dynamic)
  ).length;
  visibleAxisSamples = samples.filter(sample =>
    Number.isFinite(sample.x) ||
    Number.isFinite(sample.y) ||
    Number.isFinite(sample.z)
  ).length;

  function update(chart, values) {
    if (!chart) return;
    chart.data.labels = [];
    chart.options.scales.x.min = samples.length ? startTime : undefined;
    chart.options.scales.x.max = samples.length ? endTime : undefined;
    chart.data.datasets.forEach((dataset, index) => {
      dataset.data = samples.map(sample => ({
        x: sample.time,
        y: values[index](sample)
      }));
    });

    if (chart === motionChart) {
      const setRange = (axis, readings, proportionalPadding, minimumPadding) => {
        const finite = readings.filter(Number.isFinite);
        if (!finite.length) {
          chart.options.scales[axis].min = undefined;
          chart.options.scales[axis].max = undefined;
          return;
        }
        const minimum = Math.min(...finite);
        const maximum = Math.max(...finite);
        const center = (minimum + maximum) / 2;
        const halfSpan = Math.max(
          (maximum - minimum) / 2,
          Math.abs(center) * proportionalPadding,
          minimumPadding
        );
        chart.options.scales[axis].min = center - halfSpan;
        chart.options.scales[axis].max = center + halfSpan;
      };

      setRange("y", samples.map(sample => sample.piezo), 0.05, 1);
      setRange("y1", samples.map(sample => sample.dynamic), 0.0002, 0.00005);
    }

    chart.update("none");
  }

  update(motionChart, [
    sample => sample.piezo,
    sample => sample.dynamic
  ]);
  update(axisChart, [
    sample => sample.x,
    sample => sample.y,
    sample => sample.z
  ]);
}

function updateEmptyTimeAxis(now = Date.now()) {
  const emptyChart = $("#chartEmpty");
  const plot = emptyChart?.querySelector(".empty-plot");
  if (!plot) return;

  const yTicks = emptyChart.querySelectorAll(".empty-y-axis span");
  if (yTicks.length && yTicks[yTicks.length - 1].textContent === "0") {
    yTicks[yTicks.length - 1].textContent = "0.0";
  }
  emptyChart.querySelector(".empty-x-label")?.remove();

  let axis = $("#emptyTimeAxis");
  if (!axis) {
    axis = document.createElement("div");
    axis.id = "emptyTimeAxis";
    axis.className = "empty-time-axis";

    Array.from({ length: 7 }).forEach(() => {
      const tick = document.createElement("span");
      tick.className = "empty-time-tick";
      tick.append(
        Object.assign(document.createElement("small"), {
          className: "empty-time-date"
        }),
        Object.assign(document.createElement("b"), {
          className: "empty-time-value"
        })
      );
      axis.append(tick);
    });

    plot.append(axis);
  }

  const start = now - CHART_WINDOW_MS;
  const tickCount = axis.querySelectorAll(".empty-time-tick").length;
  const times = Array.from(
    { length: tickCount },
    (_, index) => start + ((now - start) * index) / (tickCount - 1)
  );
  axis.querySelectorAll(".empty-time-tick").forEach((tick, index) => {
    const time = new Date(times[index]);
    const dateLabel = time.toLocaleDateString([], {
      month: "short",
      day: "numeric"
    });
    const timeLabel = time.toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit",
      second: "2-digit"
    });
    const dateElement = tick.querySelector(".empty-time-date");
    const timeElement = tick.querySelector(".empty-time-value");
    if (dateElement.textContent !== dateLabel) {
      dateElement.textContent = dateLabel;
    }
    if (timeElement.textContent !== timeLabel) {
      timeElement.textContent = timeLabel;
    }
  });

}

function setOverall(severity, title, summary) {
  const overall = $("#overallDecision");
  if (!overall) return;

  overall.dataset.sev = severity;
  const titleElement = $("#overallTitle");
  const summaryElement = $("#overallSummary");

  if (titleElement && summaryElement) {
    titleElement.textContent = title;
    summaryElement.textContent = summary;
  } else {
    overall.textContent = title;
  }
}

/* =========================================
   SENSOR PROCESSING
========================================= */

function getSeverity(reading) {
  if (reading.dynamic >= settings.crit) {
    return "critical";
  }

  if (
    reading.dynamic >= settings.warn ||
    reading.sw === true ||
    reading.piezoTriggered === true
  ) {
    return "warning";
  }

  return "normal";
}

function logEvent(reading) {
  const activeEvent = history.find(event => event.id === activeEventId);

  if (["warning", "critical"].includes(reading.severity)) {
    const snapshot = {
      dynamicG: reading.dynamic,
      resultantG: reading.total,
      xG: reading.x,
      yG: reading.y,
      zG: reading.z,
      piezoValue: reading.piezoValue,
      piezoPeak: reading.piezoPeak,
      sw420Triggered: reading.sw,
      vibrationLevel: reading.vibration,
      deviceStatus: reading.status
    };

    if (activeEvent) {
      activeEvent.endTime = reading.time;
      activeEvent.durationMs = Math.max(0, reading.time - activeEvent.startTime);
      if (reading.severity === "critical") activeEvent.level = "critical";
      if (Number.isFinite(reading.dynamic)) {
        activeEvent.peakDynamicG = Math.max(
          activeEvent.peakDynamicG ?? reading.dynamic,
          reading.dynamic
        );
      }
      activeEvent.latestReadings = snapshot;
    } else {
      const event = {
        id: "SX-" + Date.now().toString().slice(-7),
        time: reading.time,
        startTime: reading.time,
        endTime: reading.time,
        durationMs: 0,
        level: reading.severity,
        location: settings.location || "Not configured",
        movement: fmt(reading.dynamic) + " g dynamic acceleration",
        peakDynamicG: Number.isFinite(reading.dynamic)
          ? reading.dynamic
          : null,
        readings: snapshot,
        latestReadings: snapshot,
        status: "Pending"
      };

      history.unshift(event);
      history = history.slice(0, 200);
      activeEventId = event.id;
      toast(reading.severity.toUpperCase() + " sensor event recorded");
    }
  } else if (activeEvent) {
    activeEvent.endTime = reading.time;
    activeEvent.durationMs = Math.max(0, reading.time - activeEvent.startTime);
    activeEvent.ended = true;
    activeEvent.latestReadings = {
      dynamicG: reading.dynamic,
      resultantG: reading.total,
      xG: reading.x,
      yG: reading.y,
      zG: reading.z,
      piezoValue: reading.piezoValue,
      piezoPeak: reading.piezoPeak,
      sw420Triggered: reading.sw,
      vibrationLevel: reading.vibration,
      deviceStatus: reading.status
    };
    activeEventId = null;
  } else {
    return;
  }

  save("seismonex.events", history);
  renderHistory();
}

function processSensorData(data) {
  const xRaw = num(data.x);
  const yRaw = num(data.y);
  const zRaw = num(data.z);

  const axes = [
    xRaw,
    yRaw,
    zRaw
  ].every(Number.isFinite);
  const hasAxisReadings = [xRaw, yRaw, zRaw].some(Number.isFinite);

  // Convert acceleration from m/s² to g.
  const unit =
    SETTINGS.accelUnit === "g"
      ? 1
      : 1 / 9.80665;

  const x = xRaw * unit;
  const y = yRaw * unit;
  const z = zRaw * unit;

  const total = axes
    ? Math.hypot(x, y, z)
    : NaN;

  const acceleration =
    num(data[FIELDS.acceleration]);

  // Approximate dynamic acceleration:
  // total acceleration magnitude minus gravity.
  const dynamic = Number.isFinite(total)
    ? Math.abs(total - 1)
    : Number.isFinite(acceleration)
      ? Math.abs(acceleration * unit - 1)
      : NaN;

  const swRaw = num(data.sw420);

  const sw = Number.isFinite(swRaw)
    ? swRaw === SETTINGS.sw420Active
    : null;

  const piezoValue = num(data.piezoValue);
  const piezoPeak = num(data.piezoPeak);
  const piezoStatus = num(data.piezoStatus);

  const piezoTriggered =
    Number.isFinite(piezoStatus)
      ? piezoStatus !== 0
      : null;

  const hasAcceleration = Number.isFinite(dynamic);
  const hasSensorReading =
    hasAcceleration ||
    Number.isFinite(xRaw) ||
    Number.isFinite(yRaw) ||
    Number.isFinite(zRaw) ||
    Number.isFinite(swRaw) ||
    Number.isFinite(piezoValue) ||
    Number.isFinite(piezoPeak) ||
    Number.isFinite(piezoStatus) ||
    (data[FIELDS.vibration] !== undefined && data[FIELDS.vibration] !== null);

  if (!hasSensorReading) {
    showBanner("No recognized sensor readings found at /" + DB.live);
    return;
  }

  const sensorTime = sensorTimestamp(data[FIELDS.time]);
  const receivedAt = Date.now();
  const time = sensorTime ?? receivedAt;

  const reading = {
    time,
    receivedAt,
    sensorTime,

    x,
    y,
    z,

    axes,
    hasAxisReadings,
    hasAcceleration,
    hasChartValues:
      Number.isFinite(piezoValue) || hasAcceleration,
    total,
    dynamic,

    sw,

    piezoValue,
    piezoPeak,
    piezoStatus,
    piezoTriggered,

    vibration:
      data[FIELDS.vibration] ?? "—",

    status:
      data[FIELDS.status] ?? "—",

    hasVibration:
      data[FIELDS.vibration] !== undefined && data[FIELDS.vibration] !== null,

    hasDeviceStatus:
      data[FIELDS.status] !== undefined && data[FIELDS.status] !== null
  };

  reading.severity = getSeverity(reading);

  if (calibrationSession) {
    if (Number.isFinite(dynamic)) calibrationSession.values.push(dynamic);
  }

  logEvent(reading);

  latest = reading;
  lastUpdate = Date.now();

  showBanner("");

  addChartSample(reading);

  renderSensors();
}

/* =========================================
   SENSOR DISPLAY
========================================= */

function renderSensors() {
  const online =
    !firebaseError &&
    latest &&
    Date.now() - lastUpdate <
      SETTINGS.offlineAfterSec * 1000;

  const chartLiveTag = $("#chartLiveTag");
  if (chartLiveTag) {
    chartLiveTag.dataset.state = online ? "ok" : "wait";
    const label = chartLiveTag.querySelector("span");
    if (label) label.textContent = online ? "LIVE" : "WAITING";
  }

  if (!online && activeEventId) {
    const activeEvent = history.find(event => event.id === activeEventId);
    if (activeEvent) {
      activeEvent.ended = true;
      activeEvent.interrupted = true;
      activeEvent.durationMs = Math.max(0, (activeEvent.endTime ?? activeEvent.startTime) - activeEvent.startTime);
      save("seismonex.events", history);
      renderHistory();
    }
    activeEventId = null;
  }

  const severity = latest
    ? online
      ? latest.severity
      : "wait"
    : "wait";

  const hero = $("#band");

  if (hero) {
    hero.dataset.sev = severity;
  }

  const word =
    firebaseError
      ? "CONNECTION ERROR"
      : severity === "normal"
      ? "Monitoring"
      : severity === "warning"
        ? "Triggered"
        : severity === "critical"
          ? "Critical movement"
          : latest
            ? "DEVICE OFFLINE"
            : "Waiting for data";

  if ($("#bandWord")) {
    $("#bandWord").textContent = word;
    $("#bandWord").dataset.s = severity;
  }

  if ($("#bandText")) {
    $("#bandText").textContent =
      firebaseError
        ? "Firebase is not receiving sensor updates."
        : severity === "normal"
        ? "No sensor trigger or significant movement detected."
        : severity === "warning"
          ? "One or more sensors detected vibration or movement."
          : severity === "critical"
            ? "High dynamic acceleration detected. Follow official safety guidance."
            : "Waiting for current sensor data from Firebase.";
  }

  if ($("#cEsp")) {
    $("#cEsp").textContent =
      latest
        ? online
          ? "Online"
          : "Offline"
        : "Waiting";

    $("#cEsp").dataset.s =
      online
        ? "ok"
        : latest
          ? "bad"
          : "wait";
  }

  if ($("#connectionDot")) {
    $("#connectionDot").dataset.state =
      online
        ? "ok"
        : latest
          ? "bad"
          : "wait";
  }

  if ($("#cMpu")) {
    $("#cMpu").textContent =
      latest
        ? latest.axes
          ? "Active"
          : "Data partial"
        : "Waiting";
  }

  if ($("#cLocation")) {
    $("#cLocation").textContent =
      settings.location || "Not configured";
  }

  if ($("#cTime")) {
    $("#cTime").textContent =
      latest
        ? latest.sensorTime
          ? timeText(latest.sensorTime)
          : "Received · " + timeText(latest.time)
        : "—";
  }

  const connectionLabel = firebaseError
    ? "Firebase error"
    : !latest
    ? "Waiting for device"
    : online
      ? "Online · streaming"
      : "Offline · no recent readings";
  if ($("#connectionStatus")) {
    $("#connectionStatus").textContent = connectionLabel;
    $("#connectionStatus").dataset.state = online ? "ok" : latest ? "bad" : "wait";
  }
  if ($("#sideDeviceStatus")) {
    $("#sideDeviceStatus").dataset.state = online ? "ok" : latest || firebaseError ? "bad" : "wait";
    $("#sideDeviceStatus").textContent = firebaseError
      ? "Firebase error"
      : online
        ? "ESP32 connected"
        : latest
          ? "ESP32 offline"
          : "Waiting for data";
  }
  if ($("#sideDeviceDetail")) {
    $("#sideDeviceDetail").textContent = online
      ? "Live data streaming"
      : firebaseError
        ? "Database connection unavailable"
        : "No live readings";
  }
  const signalBars = document.querySelector(".signal-bars");
  if (signalBars) signalBars.dataset.state = online ? "ok" : "wait";
  if ($("#chartEmpty")) {
    $("#chartEmptyTitle").textContent = firebaseError
      ? "Connection error"
      : !latest
        ? "No data yet"
        : !latest.sensorTime
          ? "Using receive time"
          : !latest.hasChartValues
            ? "No plotted sensor values"
          : "No readings in this range";
    $("#chartEmptyDescription").textContent = firebaseError
      ? "Firebase connection unavailable"
      : !latest
        ? "Waiting for sensor readings..."
        : !latest.sensorTime
          ? "No device timestamp; live samples are timed when received."
          : !latest.hasChartValues
            ? "No Piezo or acceleration value is available for this graph."
            : "Waiting for timestamped readings in the selected window.";
    $("#chartEmpty").hidden =
      Boolean(!firebaseError && online && visibleChartSamples > 0);
    $("#chartEmpty").parentElement.classList.toggle(
      "show-empty",
      !$("#chartEmpty").hidden
    );
  }
  if ($("#axisChartEmpty")) {
    $("#axisChartEmpty").textContent = firebaseError
      ? "Firebase connection unavailable"
      : latest && !latest.hasAxisReadings
        ? "MPU6050 axis readings are not available."
        : "Waiting for MPU6050 axis readings...";
    $("#axisChartEmpty").hidden =
      Boolean(!firebaseError && online && visibleAxisSamples > 0);
    $("#axisChartEmpty").parentElement.classList.toggle(
      "show-empty",
      !$("#axisChartEmpty").hidden
    );
  }
  if ($("#dashboardEvent")) {
    $("#dashboardEvent").textContent = history.length
      ? timeText(history[0].startTime ?? history[0].time)
      : "No recent events";
  }

  renderHealth(online);

  if (!latest) {
    const state = firebaseError ? "bad" : "wait";
    const badge = firebaseError ? "ERROR" : "WAITING";
    setPill("#piezoBadge", state, badge);
    setPill("#mpuBadge", state, badge);
    setPill("#swBadge", state, badge);
    $("#piezoStatus").textContent = firebaseError ? "Connection error" : "Waiting for data";
    $("#swStatus").textContent = firebaseError ? "Connection error" : "Waiting for data";
    $("#mpuDynamic").textContent = "—";
    $("#mpuTotal").textContent = "—";
    $("#piezoValue").textContent = "—";
    $("#piezoPeak").textContent = "—";
    $("#swValue").textContent = "—";
    $("#axisX").textContent = "—";
    $("#axisY").textContent = "—";
    $("#axisZ").textContent = "—";
    setDecision("Piezo", state, firebaseError ? "Connection error" : "Waiting");
    setDecision("Mpu", state, firebaseError ? "Connection error" : "Waiting");
    setDecision("Sw", state, firebaseError ? "Connection error" : "Waiting");
    setOverall(
      firebaseError ? "bad" : "wait",
      firebaseError ? "Overall: Connection error" : "Overall: Waiting",
      firebaseError
        ? "Unable to receive sensor data from Firebase."
        : "No sensor readings received yet."
    );
    return;
  }

  const r = latest;

  const piezoSeen =
    Number.isFinite(r.piezoValue) ||
    Number.isFinite(r.piezoPeak) ||
    Number.isFinite(r.piezoStatus);
  const piezoStatusSeen = Number.isFinite(r.piezoStatus);
  const mpuSeen = r.hasAcceleration;

  // PIEZO
  $("#piezoValue").textContent =
    fmt(r.piezoValue);

  $("#piezoPeak").textContent =
    fmt(r.piezoPeak, 0);

  $("#piezoStatus").textContent =
    r.piezoTriggered === null
      ? "No status"
      : r.piezoTriggered
        ? "Triggered (1)"
        : "Idle (0)";

  setPill(
    "#piezoBadge",
    !online
      ? "bad"
      : !piezoSeen
        ? ""
        : !piezoStatusSeen
        ? ""
        : r.piezoTriggered
        ? "warn"
        : "ok",

    !online
      ? "OFFLINE"
      : !piezoSeen
      ? "NO DATA"
      : !piezoStatusSeen
      ? "NO STATUS"
      : r.piezoTriggered
        ? "TRIGGERED"
        : "NORMAL"
  );

  // MPU6050
  $("#mpuDynamic").textContent =
    mpuSeen ? fmt(r.dynamic) + " g" : "—";

  $("#mpuTotal").textContent =
    r.axes ? fmt(r.total) + " g" : "—";

  $("#axisX").textContent =
    Number.isFinite(r.x) ? fmt(r.x) + " g" : "—";

  $("#axisY").textContent =
    Number.isFinite(r.y) ? fmt(r.y) + " g" : "—";

  $("#axisZ").textContent =
    Number.isFinite(r.z) ? fmt(r.z) + " g" : "—";

  setPill(
    "#mpuBadge",

    !online
      ? "bad"
      : !mpuSeen
      ? ""
      : r.dynamic >= settings.crit
      ? "bad"
      : r.dynamic >= settings.warn
        ? "warn"
        : "ok",

    !online
      ? "OFFLINE"
      : !mpuSeen
      ? "NO DATA"
      : r.dynamic >= settings.crit
      ? "HIGH"
      : r.dynamic >= settings.warn
        ? "MOVEMENT"
        : "NORMAL"
  );

  // SW-420
  $("#swValue").textContent =
    r.sw === null
      ? "—"
      : r.sw
        ? "HIGH (1)"
        : "LOW (0)";

  $("#swStatus").textContent =
    !online
      ? "OFFLINE"
      : r.sw === null
      ? "No sw420 field"
      : r.sw
        ? "Vibration detected"
        : "No vibration detected";

  $("#swLogic").textContent =
    SETTINGS.sw420Active === 1
      ? "Active HIGH"
      : "Active LOW";

  setPill(
    "#swBadge",

    !online
      ? "bad"
      : r.sw === null
      ? ""
      : r.sw
        ? "warn"
        : "ok",

    !online
      ? "OFFLINE"
      : r.sw === null
      ? "NO DATA"
      : r.sw
        ? "TRIGGERED"
        : "NORMAL"
  );

  // LIVE DATA
  if ($("#rAcc")) {
    $("#rAcc").textContent =
      fmt(r.dynamic) + " g";
  }

  if ($("#rLvl")) {
    $("#rLvl").textContent =
      safe(r.vibration);
  }

  if ($("#rTotal")) {
    $("#rTotal").textContent =
      fmt(r.total) + " g";
  }

  if ($("#mpuStatus")) {
    $("#mpuStatus").textContent =
      !mpuSeen
        ? "No acceleration data"
        : r.axes
        ? "X/Y/Z acceleration received"
        : "Acceleration received";
  }

  if ($("#swLive")) {
    $("#swLive").textContent =
      r.sw === null
        ? "No SW-420 data"
        : r.sw
          ? "Triggered (1)"
          : "Not triggered (0)";
  }

  if ($("#piezoLive")) {
    $("#piezoLive").textContent =
      `Value ${safe(r.piezoValue)} · ` +
      `Peak ${safe(r.piezoPeak)} · ` +
      `Status ${safe(r.piezoStatus)}`;
  }

  // SENSOR DECISION
  setDecision(
    "Piezo",

    !online
      ? "bad"
      : r.piezoTriggered
      ? "warn"
      : piezoStatusSeen
        ? "ok"
        : "",

    !online
      ? "Offline"
      : r.piezoTriggered
      ? "Trigger"
      : piezoStatusSeen
        ? "Normal"
        : piezoSeen
          ? "No status"
          : "No data"
  );

  setDecision(
    "Mpu",

    !online
      ? "bad"
      : !mpuSeen
      ? ""
      : r.dynamic >= settings.crit
      ? "bad"
      : r.dynamic >= settings.warn
        ? "warn"
        : "ok",

    !online
      ? "Offline"
      : !mpuSeen
      ? "No data"
      : r.dynamic >= settings.crit
      ? "High movement"
      : r.dynamic >= settings.warn
        ? "Movement"
        : "Normal"
  );

  setDecision(
    "Sw",

    !online
      ? "bad"
      : r.sw
      ? "warn"
      : r.sw === false
        ? "ok"
        : "",

    !online
      ? "Offline"
      : r.sw
      ? "Vibration"
      : r.sw === false
        ? "No trigger"
        : "No data"
  );

  const summary =
    severity === "normal"
      ? "No sensor activity detected."
      : severity === "warning"
        ? "Sensor activity detected. Review individual outputs."
        : severity === "critical"
          ? "High dynamic acceleration detected. Follow official safety guidance."
          : "No current sensor data.";
  setOverall(severity, "Overall: " + word, summary);

  if ($("#recent")) {
    $("#recent").textContent =
      severity === "normal"
        ? "No sensor trigger or significant movement detected."
        : "Sensor activity detected. Review individual sensor outputs.";
  }
}

/* =========================================
   EVENT HISTORY
========================================= */

function eventDuration(event) {
  const duration = Number(event.durationMs);
  if (!Number.isFinite(duration)) return "Not available";
  if (!event.ended) return "Ongoing";
  if (duration < 1000) return "< 1 sec";
  const seconds = Math.round(duration / 1000);
  return seconds < 60
    ? `${seconds} sec`
    : `${Math.floor(seconds / 60)} min ${seconds % 60} sec`;
}

function renderReadingDetails(readings = {}) {
  const labels = [
    ["dynamicG", "Dynamic acceleration", " g"],
    ["resultantG", "Resultant acceleration", " g"],
    ["xG", "X axis", " g"],
    ["yG", "Y axis", " g"],
    ["zG", "Z axis", " g"],
    ["piezoValue", "Piezo value", ""],
    ["piezoPeak", "Piezo peak", ""],
    ["sw420Triggered", "SW-420 trigger", ""],
    ["vibrationLevel", "Vibration level", ""],
    ["deviceStatus", "Device status", ""]
  ];
  return labels.map(([key, label, unit]) => {
    const value = readings[key];
    const shown = value === undefined || value === null || value === ""
      ? "—"
      : typeof value === "number" && Number.isFinite(value)
        ? `${value.toFixed(3)}${unit}`
        : String(value);
    return `<div><dt>${label}</dt><dd>${escapeHtml(shown)}</dd></div>`;
  }).join("");
}

function filteredEvents() {
  const query = ($("#eventSearch")?.value || "").toLowerCase();
  const filter = $("#eventFilter")?.value || "";
  const dateRange = Number($("#eventDateFilter")?.value || 0);
  const cutoff = dateRange ? Date.now() - dateRange : 0;

  return history.filter(event =>
    (!filter || event.level === filter) &&
    (!cutoff || (sensorTimestamp(event.startTime ?? event.time) ?? 0) >= cutoff) &&
    JSON.stringify(event).toLowerCase().includes(query)
  );
}

function renderHistory() {
  const rows = filteredEvents();
  const count = $("#historyCount");
  const exportButton = $("#exportEvents");

  if (count) {
    count.textContent =
      `${rows.length} event${rows.length === 1 ? "" : "s"}`;
  }
  if (exportButton) exportButton.disabled = rows.length === 0;

  if ($("#allEvents")) {
    $("#allEvents").innerHTML = rows.length
      ? rows.map(event => {
        const severity = event.level === "critical" ? "critical" : "warning";
        return `
        <tr class="event-row">
          <td>
            <span class="history-event-type">
              <i class="${severity}" aria-hidden="true"></i>
              <span>Sensor threshold event<small>${escapeHtml(event.id)}</small></span>
            </span>
          </td>
          <td>${timeText(event.startTime ?? event.time)}</td>
          <td>${escapeHtml(event.location)}</td>
          <td>
            <span class="pill ${severity}">
              ${escapeHtml(severity)}
            </span>
          </td>
          <td><span class="history-response">${escapeHtml(event.status)}</span></td>
          <td><button class="btn event-detail-toggle" type="button" aria-expanded="false">View details</button></td>
        </tr>
        <tr class="event-detail-row" hidden><td colspan="6"><div class="event-detail">
          <div class="event-detail-meta"><span>Started <b>${timeText(event.startTime ?? event.time)}</b></span><span>${event.interrupted ? "Last reading" : "End status"} <b>${event.ended ? timeText(event.endTime) : Number.isFinite(Number(event.durationMs)) ? "Ongoing" : "Not recorded"}</b></span><span>Duration <b>${eventDuration(event)}${event.interrupted ? " (approx.)" : ""}</b></span><span>Peak dynamic <b>${Number.isFinite(event.peakDynamicG) ? fmt(event.peakDynamicG) + " g" : "Not available"}</b></span></div>
          <h4>Readings at start</h4><dl>${renderReadingDetails(event.readings)}</dl>
          ${event.latestReadings && event.ended ? `<h4>Readings at end</h4><dl>${renderReadingDetails(event.latestReadings)}</dl>` : ""}
        </div></td></tr>
      `;
      }).join("")
      : `
        <tr>
          <td colspan="6" class="history-empty-cell">
            <div class="history-empty-state">
              <svg viewBox="0 0 48 48" aria-hidden="true">
                <ellipse cx="20" cy="8" rx="14" ry="5"/>
                <path d="M6 8v22c0 3 6 5 14 5 2 0 4-.1 6-.4M34 8v11M6 19c0 3 6 5 14 5 2 0 4-.1 6-.4M6 30c0 3 6 5 14 5"/>
                <circle cx="36" cy="34" r="9"/>
                <path d="M36 29v5l3 2"/>
              </svg>
              <b>${history.length ? "No matching events" : "No event records yet"}</b>
              <small>${history.length
                ? "Try changing the search term, date range, or severity."
                : "Warning and critical sensor events will appear here when recorded."}</small>
              ${history.length
                ? '<button class="btn" id="clearEventFilters" type="button">Clear filters</button>'
                : '<a class="btn" href="#dashboard">View dashboard</a>'}
            </div>
          </td>
        </tr>
      `;
  }

  const pending =
    history.filter(event => event.status === "Pending");

  if ($("#activeAlerts")) {
    $("#activeAlerts").innerHTML = pending.length
      ? pending.map(event => `
        <p>
          <b>
            ${escapeHtml(event.id)} ·
            ${escapeHtml(event.level.toUpperCase())}
          </b>
          <br>
          <small>
            ${timeText(event.time)} ·
            ${escapeHtml(event.location)}
          </small>
        </p>
      `).join("<hr>")
      : "No active alerts. Monitoring is standing by.";
  }

  if ($("#alertBadge")) {
    $("#alertBadge").hidden = !pending.length;
    $("#alertBadge").textContent = pending.length;
  }
}

/* =========================================
   EMERGENCY CONTACTS
========================================= */

function renderContacts() {
  if (!$("#contactList")) return;

  const savedContactsHeading = $("#savedContactsHeading");
  if (savedContactsHeading) {
    savedContactsHeading.hidden = contacts.length === 0;
  }

  $("#contactList").innerHTML = contacts.map((contact, index) => {
    const rawName = String(contact.name || "Emergency contact");
    const name = escapeHtml(rawName);
    const initial = escapeHtml(rawName.trim()[0] || "?");
    const details = [contact.phone, contact.email]
      .filter(Boolean)
      .map(escapeHtml)
      .join(" · ");
    const organization = [contact.role, contact.org]
      .filter(Boolean)
      .map(escapeHtml)
      .join(" · ");

    return `
      <article class="saved-contact-card">
        <span class="saved-contact-avatar" aria-hidden="true">${initial}</span>
        <div class="saved-contact-info">
          <b>${name}</b>
          <small>${organization || "Personal emergency contact"}</small>
          <small>${details}</small>
        </div>
        <button class="btn" data-delete="${index}" type="button" aria-label="Remove ${name}">
          Remove
        </button>
      </article>
    `;
  }).join("");

  document.querySelectorAll("[data-delete]").forEach(button => {
    button.onclick = () => {
      const index = Number(button.dataset.delete);

      if (confirm("Remove this emergency contact?")) {
        contacts.splice(index, 1);

        save("seismonex.contacts", contacts);

        renderContacts();
        toast("Contact removed");
      }
    };
  });
}

function renderResponseContacts() {
  document.querySelectorAll("[data-response-contact]").forEach(card => {
    const details = responseContacts[card.dataset.responseContact];
    const caption = [details?.person, details?.phone, details?.email]
      .filter(Boolean)
      .join(" · ");

    card.querySelector("small").textContent =
      caption || "Contact details not yet added";
  });
}

/* =========================================
   NAVIGATION
========================================= */

function navigate() {
  const requested = location.hash.slice(1);

  const page = pages[requested]
    ? requested
    : "dashboard";

  document.querySelectorAll(".page").forEach(element => {
    element.hidden = element.id !== page;
  });

  document.querySelectorAll("nav a").forEach(element => {
    element.classList.toggle(
      "on",
      element.hash === "#" + page
    );
  });

  if ($("#title")) {
    $("#title").textContent = pages[page][0];
  }

  if ($("#sub")) {
    $("#sub").textContent = pages[page][1];
  }

  if (page === "bmkg") {
    fetchUsgs(true);
  }
}

/* =========================================
   WORLD EARTHQUAKE UPDATE
========================================= */

function distanceKm(a, b) {
  const rad = value => value * Math.PI / 180;
  const earthRadius = 6371;

  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);

  const value =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) *
    Math.cos(rad(b.lat)) *
    Math.sin(dLon / 2) ** 2;

  return earthRadius *
    2 *
    Math.atan2(
      Math.sqrt(value),
      Math.sqrt(1 - value)
    );
}

function getInstallationCoords() {
  const lat = Number(settings.lat);
  const lon = Number(settings.lon);

  if (
    settings.lat === "" ||
    settings.lon === "" ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon)
  ) {
    return null;
  }

  return { lat, lon };
}

function parseCoord(value) {
  if (value === undefined || value === null) {
    return NaN;
  }

  const text = String(value).trim().replace(",", ".");
  const match = text.match(/-?\d+(?:\.\d+)?/);

  if (!match) return NaN;

  let result = Number(match[0]);

  if (/\b(S|LS|South)\b/i.test(text)) {
    result = -Math.abs(result);
  }

  if (/\b(W|BB|Barat)\b/i.test(text)) {
    result = -Math.abs(result);
  }

  return result;
}

const USGS_PHILIPPINES_URL = "https://earthquake.usgs.gov/fdsnws/event/1/query";
const USGS_LOOKBACK_DAYS = 30;
const PHILIPPINES_BOUNDS = {
  minlatitude: 4,
  maxlatitude: 22,
  minlongitude: 115,
  maxlongitude: 130
};

function philippinesEarthquakeUrl() {
  const url = new URL(USGS_PHILIPPINES_URL);
  url.search = new URLSearchParams({
    format: "geojson",
    starttime: new Date(Date.now() - USGS_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString(),
    eventtype: "earthquake",
    orderby: "time",
    limit: "2000",
    ...Object.fromEntries(
      Object.entries(PHILIPPINES_BOUNDS).map(([key, value]) => [key, String(value)])
    )
  }).toString();
  return url.toString();
}

/* =========================================
   PHILIPPINES EARTHQUAKE FEED (USGS CATALOG)
========================================= */

function normalizeUsgsFeature(feature) {
  const [lon, lat, depth] = feature?.geometry?.coordinates || [];

  return {
    magnitude: Number(feature?.properties?.mag),
    region: feature?.properties?.place || "Location not provided",
    time: Number(feature?.properties?.time),
    depth: Number.isFinite(Number(depth)) ? `${Number(depth).toFixed(1)} km` : "—",
    coords: Number.isFinite(Number(lat)) && Number.isFinite(Number(lon))
      ? { lat: Number(lat), lon: Number(lon) }
      : null,
    url: feature?.properties?.url || ""
  };
}

function formatUsgsTime(value) {
  return Number.isFinite(value)
    ? new Date(value).toLocaleString()
    : "Time not provided";
}

function showUsgsFetchError(message) {
  if ($("#usgsList")) {
    $("#usgsList").innerHTML = `
      <div class="empty">
        Unable to load Philippines earthquake data right now.
        <br>
        <a href="${escapeHtml(philippinesEarthquakeUrl())}" target="_blank" rel="noopener">Open the USGS Philippines earthquake query</a>.
        <br>
        <small>${escapeHtml(message)}</small>
      </div>`;
  }

  if ($("#usgsSummary")) {
    $("#usgsSummary").textContent = "Philippines earthquake data temporarily unavailable.";
  }

  if ($("#bmkgPreview")) {
    $("#bmkgPreview").textContent = "Philippines earthquake data temporarily unavailable.";
  }
  ["previewMagnitude", "previewLocation", "previewDepth", "previewDate"].forEach(id => {
    if ($("#" + id)) $("#" + id).textContent = "—";
  });
}

function showNoPhilippinesEarthquakes() {
  const message = `No earthquakes were reported in the Philippines region during the past ${USGS_LOOKBACK_DAYS} days.`;
  if ($("#bmkgMagnitude")) $("#bmkgMagnitude").textContent = "No events";
  if ($("#bmkgRegion")) $("#bmkgRegion").textContent = message;
  if ($("#bmkgTime")) $("#bmkgTime").textContent = "";
  if ($("#bmkgDepth")) $("#bmkgDepth").textContent = "—";
  if ($("#bmkgCoords")) $("#bmkgCoords").textContent = "—";
  if ($("#bmkgDistance")) $("#bmkgDistance").textContent = "—";
  if ($("#bmkgPreview")) $("#bmkgPreview").textContent = message;
  ["previewMagnitude", "previewLocation", "previewDepth", "previewDate"].forEach(id => {
    if ($("#" + id)) $("#" + id).textContent = "—";
  });
  if ($("#usgsSummary")) $("#usgsSummary").textContent = `0 reported events in the Philippines region in the past ${USGS_LOOKBACK_DAYS} days · USGS catalog`;
  if ($("#usgsList")) $("#usgsList").innerHTML = `<div class="empty">${message}</div>`;
}

async function fetchUsgs(force = false) {
  if (!force && Date.now() - lastUsgsFetch < 55000) return;

  lastUsgsFetch = Date.now();

  if ($("#usgsList")) {
    $("#usgsList").innerHTML =
      `<div class="empty">Loading recent Philippines earthquake data…</div>`;
  }

  try {
    const response = await fetch(philippinesEarthquakeUrl(), { cache: "no-store" });

    if (response.status === 204) {
      showNoPhilippinesEarthquakes();
      return;
    }

    if (!response.ok) {
      throw new Error("USGS returned HTTP " + response.status + ".");
    }

    const payload = await response.json();
    const earthquakes = (Array.isArray(payload?.features) ? payload.features : [])
      .map(normalizeUsgsFeature)
      .sort((a, b) => b.time - a.time);

    if (!earthquakes.length) {
      showNoPhilippinesEarthquakes();
      return;
    }

    const latestEvent = earthquakes[0];
    const site = getInstallationCoords();

    if ($("#bmkgMagnitude")) {
      $("#bmkgMagnitude").textContent = Number.isFinite(latestEvent.magnitude)
        ? "M " + latestEvent.magnitude.toFixed(1)
        : "No latest event";
    }
    if ($("#bmkgRegion")) $("#bmkgRegion").textContent = latestEvent.region;
    if ($("#bmkgTime")) $("#bmkgTime").textContent = formatUsgsTime(latestEvent.time);
    if ($("#bmkgDepth")) $("#bmkgDepth").textContent = latestEvent.depth;
    if ($("#bmkgCoords")) {
      $("#bmkgCoords").textContent = latestEvent.coords
        ? `${latestEvent.coords.lat.toFixed(2)}, ${latestEvent.coords.lon.toFixed(2)}`
        : "—";
    }
    if ($("#bmkgDistance")) {
      $("#bmkgDistance").textContent = site && latestEvent.coords
        ? Math.round(distanceKm(site, latestEvent.coords)) + " km"
        : "Set location";
    }
    if ($("#bmkgPreview")) {
      $("#bmkgPreview").textContent = Number.isFinite(latestEvent.magnitude)
        ? `Latest Philippines-region event: M${latestEvent.magnitude.toFixed(1)} · ${latestEvent.region}`
        : "Latest Philippines-region event unavailable";
    }
    if ($("#previewMagnitude")) {
      $("#previewMagnitude").textContent = Number.isFinite(latestEvent.magnitude)
        ? "M " + latestEvent.magnitude.toFixed(1)
        : "—";
    }
    if ($("#previewLocation")) $("#previewLocation").textContent = latestEvent.region;
    if ($("#previewDepth")) $("#previewDepth").textContent = latestEvent.depth;
    if ($("#previewDate")) $("#previewDate").textContent = formatUsgsTime(latestEvent.time);

    if ($("#usgsSummary")) {
      $("#usgsSummary").textContent =
        `${earthquakes.length} events in the Philippines region in the past ${USGS_LOOKBACK_DAYS} days · newest first · USGS catalog`;
    }

    if ($("#usgsList")) {
      $("#usgsList").innerHTML = earthquakes.map(quake => {
        const title = escapeHtml(quake.region);
        const location = quake.url
          ? `<a href="${escapeHtml(quake.url)}" target="_blank" rel="noopener">${title}</a>`
          : title;
        const coords = quake.coords
          ? ` · ${quake.coords.lat.toFixed(2)}, ${quake.coords.lon.toFixed(2)}`
          : "";

        return `
          <div class="quake-row">
            <div class="quake-mag">M ${Number.isFinite(quake.magnitude) ? quake.magnitude.toFixed(1) : "—"}</div>
            <div><b>${location}</b><small>${escapeHtml(formatUsgsTime(quake.time))}${coords}</small></div>
            <div class="quake-depth">Depth<br><b>${escapeHtml(quake.depth)}</b></div>
          </div>`;
      }).join("");
    }
  } catch (error) {
    console.error("USGS fetch error:", error);
    showUsgsFetchError(error.message);
  }
}

/* =========================================
   FIREBASE CONNECTION
========================================= */

async function connectFirebase() {
  const version = "10.14.1";

  const [
    appModule,
    databaseModule
  ] = await Promise.all([
    import(
      `https://www.gstatic.com/firebasejs/${version}/firebase-app.js`
    ),
    import(
      `https://www.gstatic.com/firebasejs/${version}/firebase-database.js`
    )
  ]);

  const app =
    appModule.initializeApp(firebaseConfig);

  const database =
    databaseModule.getDatabase(app);

  const accountButton = $("#accountButton");
  const loginDialog = $("#loginDialog");
  const loginForm = $("#loginForm");
  const sensorRef = databaseModule.ref(database, DB.live);
  let stopSensorListener = null;

  function attachSensorListener() {
    if (stopSensorListener) stopSensorListener();

    firebaseError = false;
    renderSensors();
    stopSensorListener = databaseModule.onValue(
      sensorRef,
      snapshot => {
        firebaseError = false;
        const data = snapshot.val();

        if (!data || typeof data !== "object") {
          showBanner("");
          renderSensors();
          return;
        }

        showBanner("");
        processSensorData(data);
      },
      error => {
        firebaseError = true;
        renderSensors();
        showBanner("Firebase error: " + error.message);
        if ($("#connectionStatus")) {
          $("#connectionStatus").textContent = "Firebase error";
          $("#connectionStatus").dataset.state = "bad";
        }
        if ($("#chartState")) $("#chartState").textContent = "Connection error";
      }
    );
  }

  try {
    const authModule = await import(
      `https://www.gstatic.com/firebasejs/${version}/firebase-auth.js`
    );
    const auth = authModule.getAuth(app);

    accountButton.onclick = () => {
      if (auth.currentUser) {
        authModule.signOut(auth).catch(error => {
          toast("Sign-out failed: " + (error.code || error.message));
        });
        return;
      }

      $("#loginErr").textContent = "";
      loginDialog.showModal();
    };

    loginForm.addEventListener("submit", async event => {
      if (event.submitter?.value === "cancel") {
        loginDialog.close();
        return;
      }

      event.preventDefault();

      const button = event.submitter;
      button.disabled = true;

      try {
        await authModule.signInWithEmailAndPassword(
          auth,
          $("#email").value.trim(),
          $("#password").value
        );

        loginDialog.close();
        loginForm.reset();
        toast("Signed in");
      } catch (error) {
        $("#loginErr").textContent =
          "Sign-in failed: " + (error.code || error.message);
      } finally {
        button.disabled = false;
      }
    });

    authModule.onAuthStateChanged(auth, user => {
      accountButton.textContent =
        user ? "Sign out" : "Sign in";
      accountButton.title =
        user?.email || "Optional sign in";

      // Database rules may require authentication. Reopen the live listener
      // whenever Firebase confirms an auth change instead of waiting for reload.
      attachSensorListener();
    });
  } catch (error) {
    console.warn("Optional Firebase authentication unavailable:", error);
    accountButton.onclick = () => {
      toast("Sign-in is temporarily unavailable");
    };

    // Keep public database reads working when Firebase Auth is unavailable.
    attachSensorListener();
  }
}

/* =========================================
   THEME
========================================= */

function toggleTheme() {
  const dark =
    document.documentElement.dataset.theme === "dark";

  document.documentElement.dataset.theme =
    dark ? "light" : "dark";

  localStorage.setItem(
    "seismonex.theme",
    document.documentElement.dataset.theme
  );

  initCharts();
  renderCharts();
}

$("#themeToggle").onclick = toggleTheme;

/* =========================================
   CHART CONTROLS
========================================= */

$("#pause").onclick = () => {
  paused = !paused;

  const pauseButton = $("#pause");
  const label = paused ? "Resume chart" : "Pause chart";
  pauseButton.querySelector("span").textContent = label;
  pauseButton.setAttribute("aria-label", label);
  pauseButton.setAttribute("aria-pressed", String(paused));
  pauseButton.querySelector("svg path").setAttribute(
    "d",
    paused ? "M8 5l11 7-11 7Z" : "M8 5v14m8-14v14"
  );
};

$("#chartFullscreen").addEventListener("click", async () => {
  try {
    if (document.fullscreenElement) {
      await document.exitFullscreen();
    } else {
      await $(".chart-card").requestFullscreen();
    }
  } catch (error) {
    toast("Could not change chart display: " + error.message);
  }
});

document.addEventListener("fullscreenchange", () => {
  motionChart?.resize();
});

/* =========================================
   HISTORY CONTROLS
========================================= */

$("#eventSearch").oninput = renderHistory;
$("#eventFilter").onchange = renderHistory;
$("#eventDateFilter").onchange = renderHistory;

function csvCell(value) {
  let text = String(value ?? "");
  if (/^[=+@\-\t\r]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}

function csvTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

$("#exportEvents").onclick = () => {
  const events = filteredEvents();
  const columns = [
    ["Event ID", event => event.id],
    ["Severity", event => event.level],
    ["Start time", event => csvTime(event.startTime ?? event.time)],
    ["End time", event => event.endTime ? csvTime(event.endTime) : ""],
    ["Duration (ms)", event => event.durationMs],
    ["Location", event => event.location],
    ["Response", event => event.status],
    ["Peak dynamic (g)", event => event.peakDynamicG],
    ["Start readings (JSON)", event => JSON.stringify(event.readings ?? {})],
    ["Latest readings (JSON)", event => JSON.stringify(event.latestReadings ?? {})]
  ];
  const csv = [
    columns.map(([name]) => csvCell(name)).join(","),
    ...events.map(event => columns.map(([, value]) => csvCell(value(event))).join(","))
  ].join("\r\n");
  const blob = new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `seismonex-events-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(`Exported ${events.length} event${events.length === 1 ? "" : "s"}`);
};

$("#allEvents").addEventListener("click", event => {
  const clearFilters = event.target.closest("#clearEventFilters");
  if (clearFilters) {
    $("#eventSearch").value = "";
    $("#eventDateFilter").value = "";
    $("#eventFilter").value = "";
    renderHistory();
    return;
  }

  const button = event.target.closest(".event-detail-toggle");
  if (!button) return;
  const row = button.closest("tr");
  const detailRow = row?.nextElementSibling;
  const opening = detailRow?.hidden ?? false;
  if (!detailRow) return;
  detailRow.hidden = !opening;
  button.setAttribute("aria-expanded", String(opening));
  button.textContent = opening ? "Hide" : "View";
});

$("#markRead").onclick = () => {
  history.forEach(event => {
    event.status = "Acknowledged";
  });

  save("seismonex.events", history);

  renderHistory();

  toast("Alerts acknowledged");
};

/* =========================================
   USGS REFRESH BUTTON
========================================= */

$("#usgsRefresh").onclick = () => {
  fetchUsgs(true);
};

/* =========================================
   CONTACT FORM
========================================= */

const closeContactDialog = () => {
  $("#contactDialog").close();
  $("#contactForm").reset();
};

$("#addContact").onclick = () => {
  $("#contactForm").reset();
  $("#contactDialogTitle").textContent = "Add emergency contact";
  $("#contactDialog").showModal();
};

$("#closeContactDialog").onclick = closeContactDialog;
$("#cancelContact").onclick = closeContactDialog;

$("#contactForm").onsubmit = event => {
  event.preventDefault();

  contacts.push({
    name: $("#contactName").value,
    org: $("#contactOrg").value,
    role: $("#contactRole").value,
    phone: $("#contactPhone").value,
    email: $("#contactEmail").value
  });

  save("seismonex.contacts", contacts);

  $("#contactDialog").close();

  event.target.reset();

  renderContacts();

  toast("Contact saved");
};

document.querySelectorAll("[data-response-contact]").forEach(card => {
  card.onclick = () => {
    editingResponseContactId = card.dataset.responseContact;
    const details = responseContacts[editingResponseContactId] || {};
    const label = card.querySelector("b").textContent;

    $("#responseContactDialogTitle").textContent = `Edit ${label} contact`;
    $("#responseContactPerson").value = details.person || "";
    $("#responseContactPhone").value = details.phone || "";
    $("#responseContactEmail").value = details.email || "";
    $("#responseContactDialog").showModal();
  };
});

const closeResponseContactDialog = () => {
  $("#responseContactDialog").close();
  editingResponseContactId = null;
};

$("#closeResponseContactDialog").onclick = closeResponseContactDialog;
$("#cancelResponseContact").onclick = closeResponseContactDialog;

$("#responseContactForm").onsubmit = event => {
  event.preventDefault();

  const person = $("#responseContactPerson").value.trim();
  const phone = $("#responseContactPhone").value.trim();
  const email = $("#responseContactEmail").value.trim();

  if (!editingResponseContactId) {
    toast("Select a local response contact first");
    return;
  }

  if (!phone && !email) {
    toast("Add a phone number or email address before saving");
    return;
  }

  responseContacts[editingResponseContactId] = { person, phone, email };
  save("seismonex.responseContacts", responseContacts);

  closeResponseContactDialog();
  renderResponseContacts();
  toast("Contact details saved");
};

/* =========================================
   SETTINGS FORM
========================================= */

function renderHealth(online = latest && Date.now() - lastUpdate < SETTINGS.offlineAfterSec * 1000) {
  const connection = $("#healthConnection");
  if (connection) {
    connection.textContent = online ? "Connected" : latest ? "No recent data" : "Waiting for data";
    connection.dataset.state = online ? "ok" : latest ? "bad" : "wait";
  }

  const quality = $("#healthQuality");
  if (quality) {
    if (!latest) {
      quality.textContent = "No readings yet";
    } else {
      const checks = [
        latest.axes,
        Number.isFinite(latest.piezoValue) || Number.isFinite(latest.piezoPeak),
        latest.sw !== null,
        latest.hasVibration,
        latest.hasDeviceStatus
      ];
      const available = checks.filter(Boolean).length;
      quality.textContent = `${available}/5 fields present${latest.axes ? " · axes OK" : " · axis data missing"}`;
    }
  }

  const calibration = settings.calibration;
  const baseline = $("#healthBaseline");
  const calibratedAt = $("#healthCalibratedAt");
  const suggestion = $("#calibrationSuggestion");
  if (baseline) baseline.textContent = calibration
    ? `${fmt(calibration.noiseP95G)} g typical noise · ${calibration.samples} samples`
    : "Not calibrated";
  if (calibratedAt) calibratedAt.textContent = calibration
    ? timeText(calibration.calibratedAt)
    : "—";
  if (suggestion) suggestion.hidden = !calibration;
  if (calibration && $("#calibrationSuggestionText")) {
    $("#calibrationSuggestionText").textContent =
      `Suggested experimental thresholds: warning ${fmt(calibration.suggestedWarnG)} g · critical ${fmt(calibration.suggestedCritG)} g`;
  }
}

function completeCalibration() {
  const values = calibrationSession?.values ?? [];
  calibrationSession = null;
  clearInterval(calibrationTimer);
  calibrationTimer = null;
  const message = $("#calibrationMessage");
  const button = $("#calibrateSensor");

  if (values.length < 5) {
    if (message) message.textContent = `Only ${values.length} readings arrived. Check the device connection and try again.`;
    if (button) button.disabled = false;
    return;
  }

  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const noiseP95G = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
  const suggestedWarnG = Math.max(0.10, Math.ceil(noiseP95G * 3 * 100) / 100);
  const suggestedCritG = Math.max(0.20, Math.ceil(noiseP95G * 6 * 100) / 100);
  settings.calibration = {
    meanG: mean,
    noiseP95G,
    samples: values.length,
    calibratedAt: Date.now(),
    suggestedWarnG,
    suggestedCritG
  };
  save("seismonex.settings", settings);
  if (message) message.textContent = `Baseline captured from ${values.length} readings. Review the suggested thresholds before applying them.`;
  if (button) {
    button.disabled = false;
    button.textContent = "Capture again";
  }
  renderHealth();
}

$("#calibrateSensor").onclick = () => {
  calibrationSession = { values: [], endsAt: Date.now() + 10000 };
  const button = $("#calibrateSensor");
  button.disabled = true;
  button.textContent = "Measuring…";
  $("#calibrationMessage").textContent = "Keep the sensor stationary; collecting readings for 10 seconds…";
  calibrationTimer = setInterval(() => {
    const remaining = Math.max(0, Math.ceil((calibrationSession?.endsAt - Date.now()) / 1000));
    if (remaining <= 0) {
      completeCalibration();
    } else if (button) {
      button.textContent = `Measuring… ${remaining}s`;
    }
  }, 250);
};

$("#applyCalibration").onclick = () => {
  if (!settings.calibration) return;
  settings.warn = settings.calibration.suggestedWarnG;
  settings.crit = settings.calibration.suggestedCritG;
  $("#settingWarn").value = settings.warn;
  $("#settingCrit").value = settings.crit;
  save("seismonex.settings", settings);
  renderSensors();
  toast("Suggested thresholds applied");
};

$("#settingsForm").onsubmit = event => {
  event.preventDefault();

  settings = {
    ...settings,

    location: $("#settingLocation").value,
    lat: $("#settingLat").value,
    lon: $("#settingLon").value,

    warn: Number($("#settingWarn").value),
    crit: Number($("#settingCrit").value),

    notify: $("#notifyOn").checked
  };

  save("seismonex.settings", settings);

  renderSensors();

  fetchUsgs(true);

  toast("Settings saved");
};

/* =========================================
   LOAD SAVED SETTINGS
========================================= */

$("#settingLocation").value =
  settings.location || "";

$("#settingLat").value =
  settings.lat ?? "";

$("#settingLon").value =
  settings.lon ?? "";

$("#settingWarn").value =
  settings.warn;

$("#settingCrit").value =
  settings.crit;

$("#notifyOn").checked =
  settings.notify !== false;

/* =========================================
   NAVIGATION EVENTS
========================================= */

window.addEventListener(
  "hashchange",
  navigate
);

/* =========================================
   INITIALIZE APPLICATION
========================================= */

initCharts();

navigate();

renderSensors();
renderHistory();
renderContacts();
renderResponseContacts();

/* =========================================
   CLOCK
========================================= */

function updateClock() {
  if ($("#clock")) {
    $("#clock").textContent =
      new Date().toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit"
      });
  }
  if (!paused) renderCharts();
}

updateClock();

setInterval(updateClock, 1000);

/* =========================================
   SENSOR DISPLAY REFRESH
========================================= */

setInterval(renderSensors, 1000);

/* =========================================
   USGS AUTO REFRESH
========================================= */

fetchUsgs(true);

setInterval(() => {
  fetchUsgs(false);
}, 60000);

/* =========================================
   START FIREBASE
========================================= */

connectFirebase().catch(error => {
  firebaseError = true;
  console.error(
    "Firebase initialization error:",
    error
  );
  showBanner(
    "Could not initialize Firebase. Check your connection and configuration."
  );
  if ($("#connectionStatus")) {
    $("#connectionStatus").textContent = "Firebase connection error";
    $("#connectionStatus").dataset.state = "bad";
  }
  if ($("#chartState")) $("#chartState").textContent = "Connection error";
});
