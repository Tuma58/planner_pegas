import cities from './data/assistant-cities.json' with { type:'json' };
import { roadKm } from './db.mjs';

const rad = Math.PI / 180;
export function nearestCity(latitude, longitude, points=cities) {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude)>90 || Math.abs(longitude)>180) return null;
  let best=null, minimum=Infinity;
  for (const [name,genitive,lat,lon] of points) {
    const distance=Math.sin((latitude-lat)*rad/2)**2 +
      Math.cos(latitude*rad)*Math.cos(lat*rad)*Math.sin((longitude-lon)*rad/2)**2;
    if (distance<minimum) {
      minimum=distance;
      best={name,genitive,lat,lon};
    }
  }
  return best && {...best,km:roadKm(latitude,longitude,best.lat,best.lon)};
}
