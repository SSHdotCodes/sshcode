import { WEB_CONNECTION_TIMINGS } from "../../../packages/client-runtime/src/connection/timings.ts";
import { checkTrips } from "./ws.network.testkit.ts";

checkTrips("Mac", () => ({ timings: WEB_CONNECTION_TIMINGS }));
