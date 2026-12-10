import { SPORTS } from "@supabody/shared";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { GarminAttribution } from "../components/GarminAttribution.js";
import { api } from "../api.js";
import { sportName } from "../format.js";
import { useUnits } from "../hooks.js";
import { ActivityTable, GetStarted, LoadError, Loading } from "./parts.js";

const PAGE = 25;
const COMMON = ["running", "cycling", "swimming", "walking", "hiking", "training", "rowing", "cross_country_skiing"];
const OTHERS = SPORTS.filter((sport) => !COMMON.includes(sport)).toSorted();

export function ActivitiesPage() {
  const units = useUnits();
  const [sport, setSport] = useState("");
  const [offset, setOffset] = useState(0);
  const list = useQuery({ queryKey: ["activities", sport, offset], queryFn: () => api.activities({ sport, limit: PAGE, offset }), placeholderData: keepPreviousData });

  if (list.isPending) return <Loading />;
  if (list.isError) return <LoadError what="your activities" />;
  const { activities, total } = list.data;
  if (total === 0 && !sport) return <GetStarted title="No activities yet" />;

  return (
    <>
      <h1>Activities</h1>
      <GarminAttribution sources={activities.map((activity) => activity.source)} />
      <div className="filters">
        <label>
          Sport
          <select
            value={sport}
            onChange={(event) => {
              setSport(event.target.value);
              setOffset(0);
            }}
          >
            <option value="">All sports</option>
            {COMMON.map((id) => (
              <option key={id} value={id}>
                {sportName(id)}
              </option>
            ))}
            <optgroup label="More">
              {OTHERS.map((id) => (
                <option key={id} value={id}>
                  {sportName(id)}
                </option>
              ))}
            </optgroup>
          </select>
        </label>
      </div>
      <section className="card">
        {total === 0 ? <p className="hint">No {sportName(sport).toLowerCase()} activities.</p> : <ActivityTable activities={activities} units={units} />}
        {total > PAGE && (
          <div className="pager">
            <button className="secondary" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
              Newer
            </button>
            <span className="hint">
              {offset + 1}–{Math.min(offset + PAGE, total)} of {total}
            </span>
            <button className="secondary" disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>
              Older
            </button>
          </div>
        )}
      </section>
    </>
  );
}
