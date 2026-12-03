import { PACE_SPORTS, type Sport } from "@supabody/shared";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { ApiError, type Streams, api } from "../api.js";
import { SERIES, Stat, TrendChart, ZoneBars } from "../charts.js";
import { type Units, clockTime, dateLabel, distance, duration, elevation, elevationUnit, elevationValue, sourceName, speedOrPace, speedUnit, speedValue, sportName, whole } from "../format.js";
import { LABELS } from "../labels.js";
import { useUnits } from "../hooks.js";
import { LoadError, Loading } from "./parts.js";
import { StrengthSection } from "./StrengthSection.js";

function StreamCharts({ streams, units }: { streams: Streams; units: Units }) {
  const { channels } = streams;
  const elapsed = channels.elapsed_s ?? [];
  const rows = elapsed.map((seconds, index) => ({
    minutes: (seconds ?? 0) / 60,
    heart_rate: channels.heart_rate?.[index] ?? null,
    power: channels.power?.[index] ?? null,
    speed: channels.speed?.[index] == null ? null : speedValue(channels.speed[index]!, units),
    altitude: channels.altitude?.[index] == null ? null : elevationValue(channels.altitude[index]!, units),
  }));
  const has = (key: "heart_rate" | "power" | "speed" | "altitude") => rows.some((row) => row[key] !== null);
  const minutes = (value: string | number) => duration(Number(value) * 60);
  const shared = { data: rows, xKey: "minutes", xType: "number" as const, xFormat: minutes, syncId: "activity", height: 170 };
  return (
    <>
      {has("heart_rate") && <TrendChart {...shared} title="Heart rate" subtitle="beats per minute" series={[{ key: "heart_rate", label: "Heart rate", color: SERIES[0], unit: "bpm" }]} />}
      {has("power") && <TrendChart {...shared} title="Power" subtitle="watts" fromZero series={[{ key: "power", label: "Power", color: SERIES[0], unit: "W" }]} />}
      {has("speed") && <TrendChart {...shared} title="Speed" subtitle={speedUnit(units)} fromZero series={[{ key: "speed", label: "Speed", color: SERIES[0], unit: speedUnit(units), digits: 1 }]} />}
      {has("altitude") && <TrendChart {...shared} title="Altitude" subtitle={elevationUnit(units)} series={[{ key: "altitude", label: "Altitude", color: SERIES[0], unit: elevationUnit(units), as: "area" }]} />}
    </>
  );
}

export function ActivityPage() {
  const { id } = useParams({ from: "/activities/$id" });
  const units = useUnits();
  const activity = useQuery({ queryKey: ["activity", id], queryFn: () => api.activity(id) });
  const streams = useQuery({ queryKey: ["activity", id, "streams"], queryFn: () => api.activityStreams(id), enabled: activity.data?.hasStreams === true });

  if (activity.isPending) return <Loading />;
  if (activity.isError) {
    if (activity.error instanceof ApiError && activity.error.status === 404) {
      return (
        <>
          <h1>Activity not found</h1>
          <p>
            It may have been deleted. <Link to="/activities">Back to activities</Link>
          </p>
        </>
      );
    }
    return <LoadError what="this activity" />;
  }
  const a = activity.data;
  const usesPace = PACE_SPORTS.has(a.sport as Sport);

  return (
    <>
      <p className="crumb">
        <Link to="/activities">Activities</Link>
      </p>
      <h1>{a.name ?? sportName(a.sport, a.subSport)}</h1>
      <p className="hint">
        {sportName(a.sport, a.subSport)} · {dateLabel(a.localDate)} at {clockTime(a.startAt, a.utcOffsetSeconds)} · {sourceName(a.source)}
        {a.device ? ` (${a.device})` : ""}
      </p>
      {a.shape && <p className="hint">{a.shape[0]!.toUpperCase() + a.shape.slice(1)}</p>}

      <section className="stats">
        <Stat label="Moving time" value={duration(a.movingTimeS ?? a.elapsedTimeS)} />
        <Stat label="Distance" value={distance(a.distanceM, units, a.sport)} />
        <Stat label={usesPace ? "Average pace" : "Average speed"} value={speedOrPace(a.avgSpeedMps, units, a.sport)} />
        <Stat label="Climb" value={elevation(a.elevationGainM, units)} />
        <Stat label="Average heart rate" value={whole(a.avgHrBpm, "bpm")} note={a.maxHrBpm === null ? undefined : `max ${Math.round(a.maxHrBpm)} bpm`} />
        {a.avgPowerW !== null && <Stat label="Average power" value={whole(a.avgPowerW, "W")} note={a.normalizedPowerW === null ? undefined : `normalized ${Math.round(a.normalizedPowerW)} W`} />}
        <Stat label="Energy" value={whole(a.energyKcal, "kcal")} />
        <Stat
          label={LABELS.load.label}
          value={a.trainingStress === null ? "–" : String(Math.round(a.trainingStress))}
          note={a.trainingStress === null ? "needs your FTP or threshold heart rate" : a.trainingStressMethod === "power" ? "from power" : a.trainingStressMethod === "heart_rate" ? "from heart rate" : a.trainingStressMethod === "pace" ? "from pace" : a.trainingStressMethod === "effort" ? "from how hard it felt" : "from the device"}
        />
      </section>

      {a.hasStreams && (
        <section className="card">
          {streams.isPending ? <Loading /> : streams.isError ? <LoadError what="the recorded data" /> : <StreamCharts streams={streams.data} units={units} />}
        </section>
      )}

      {(a.hrZoneSeconds || a.powerZoneSeconds) && (
        <section className="card two-col">
          {a.hrZoneSeconds && <ZoneBars title="Time in heart-rate zones" seconds={a.hrZoneSeconds} format={duration} />}
          {a.powerZoneSeconds && <ZoneBars title="Time in power zones" seconds={a.powerZoneSeconds} format={duration} />}
        </section>
      )}

      {a.strength && a.strength.length > 0 && <StrengthSection exercises={a.strength} units={units} />}

      {a.laps.length > 1 && (
        <section className="card">
          <h2>Laps</h2>
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th className="num">Lap</th>
                  <th className="num">Time</th>
                  <th className="num">Distance</th>
                  <th className="num">{usesPace ? "Pace" : "Speed"}</th>
                  <th className="num">Avg heart rate</th>
                  {a.avgPowerW !== null && <th className="num">Avg power</th>}
                </tr>
              </thead>
              <tbody>
                {a.laps.map((lap) => (
                  <tr key={lap.index}>
                    <td className="num">{lap.index + 1}</td>
                    <td className="num">{duration(lap.movingTimeS ?? lap.elapsedTimeS)}</td>
                    <td className="num">{distance(lap.distanceM, units, a.sport)}</td>
                    <td className="num">{speedOrPace(lap.avgSpeedMps, units, a.sport)}</td>
                    <td className="num">{whole(lap.avgHrBpm, "bpm")}</td>
                    {a.avgPowerW !== null && <td className="num">{whole(lap.avgPowerW, "W")}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {a.alsoReportedBy.length > 0 && (
        <p className="hint">
          Also reported by:{" "}
          {a.alsoReportedBy.map((copy, index) => (
            <span key={copy.id}>
              {index > 0 && ", "}
              <Link to="/activities/$id" params={{ id: copy.id }}>
                {sourceName(copy.source)}
              </Link>
            </span>
          ))}
          . The copy from your most trusted source is the one counted.
        </p>
      )}
      <p className="hint">To rename or delete this activity, ask your AI assistant.</p>
    </>
  );
}
