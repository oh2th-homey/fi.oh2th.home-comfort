# How to

## Follow who is home

- When someone came home, **Set occupancy** to Home.
- When the last person left, **Set occupancy** to Out.
- Optional: when someone is on the way, for example near home by geofence, **Set occupancy** to
  Coming home.

<img src="images/flow-occupancy.png" alt="Setting occupancy from presence" width="560">

All zones react at once. Home and Coming home give comfort, Out gives eco. For days away, use
[Away](#leave-for-days) instead.

## Guests in the guest room

Set the guest room zone's **Occupancy** to Always eco. When guests come, run **Follow home for
24 hours** on that zone. The room then follows who is home like the other rooms. Each run adds
24 hours, so a button flow can extend the stay one day at a time. The zone shows the hours left
under **Follow home**. When the time runs out, or after **Use own occupancy setting**, the room
goes back to Always eco.

<img src="images/zone-device-guest.png" alt="A guest room following home for 24 hours" width="300">

## Heat on the best prices

1. Choose the price device from Power by the Hour (see [Prices](Prices)).
2. Each zone plans its heat on the known prices, from now to the end of tomorrow's prices once
   they are published. Each hour or more gets one of three levels around comfort (or eco when
   nobody is home):
   - **Lower**, by the zone's offset (0.5 °C at first): price spikes, and stretches clearly
     dearer than the hours around them. Spikes less than an hour or so apart are one block of at
     most 4 hours.
   - **Higher**, by the same offset: the cheapest hours before a lower block store the heat the
     zone skips in it, and clearly cheaper stretches heat a little more. With the
     [outdoor forecast](Home-Controller#outdoor-forecast) on, colder hours need more stored heat,
     cheap hours before a cold snap pre-heat, and nothing is stored before a warm spell.
   - **Target**: comfort or eco as usual.

   A zone changes level a few times a day instead of at every expensive quarter, so heat pumps
   and air conditioners follow the plan too. The plan is made again when new prices arrive, the
   forecast changes by 2 °C or more, or something changes (occupancy, setpoints, season). The
   running block is kept until it ends, except for a new price spike.
3. Each zone learns its own offset (0.5-1 °C), how far it looks for cheaper hours and how
   small a price difference counts. It changes one of them a small step at a time, at most once
   a day after three days at similar outdoor temperatures, and keeps the step only when the
   zone's average price got lower. The zone's settings show what it has learned under
   **Learned**. Zones without a power meter keep the 0.5 °C offset.
4. Two price levels for the whole home, 0 for none. **Price level** on the controller shows
   where the price is, and **Price level changed** warns (for example by a notification):
   - **High above**: a warning only; heating runs as planned.
   - **Expensive above**: always a lower block. Hot tubs and water heaters don't heat at all, not
     even to hold Keep: they wait for the price to drop (a water heater's night block still
     heats). **Heating held by the price ceiling** warns when the hot water runs low meanwhile.

The zone shows its level now as **Plan**. The controller shows **Expensive now** during a lower
block of the home's plan (the same rules with the starting values). Use **Expensive now changed**
or **Price is expensive** for other things that should follow the price.

Boost, an open window, Off and Manual override the plan. An **Auxiliary heater** zone keeps its
own rule: eco, comfort when needed, and eco during Expensive now.

## Heat a room with a heater on a plug or relay

1. In the zone, pick the plug or relay as **Relay** and a temperature sensor in the same room as
   **Sensor**.
2. The zone switches the relay by the relay band around the target. The relay stays on or off
   for at least the **Relay minimum on and off time** (default 5 minutes). In eco the target is
   lower, so the heater stays off until the room cools below it.
3. Without a temperature from an available sensor the relay stays off and the zone shows a
   problem.

If relay off means heating in your wiring, tick **Inverted** for that relay.

## Use an air conditioner or air-to-air heat pump

1. Pick it as **Air conditioner**, and as **Sensor** if it measures the room.
2. On the configure page, choose **Eco**: the eco setpoint, or fan. With fan, the unit switches
   to fan when the zone goes to eco and back when eco ends. While Away is on it heats at the
   eco setpoint instead, because it may be the main heat source, and uses fan only while the room
   is at least 1 °C above eco.
3. The zone now shows **Comfort cool** and **Eco cool**. In the cooling season the unit cools to
   comfort cool, or to eco cool in eco.

If your air conditioner app has fan mode only as its own flow card, use the zone's **Eco
changed** trigger to run that card.

### Let the app choose heating or cooling

Set the Home Controller's season to **Automatic**. It heats when the past days have been cold and
cools when they have been warm and the rooms with air conditioners are warm too. See
[Automatic season](Home-Controller#automatic-season).

## Save heat while a window is open

Pick the window or door contact as **Window/door** in the zone. When one has been open for the
**Eco after door/window open** time, the zone goes to eco. It returns when all its windows and
doors are closed. Use **Eco changed** if you want a notification.

## Heat a floor only in hard frost

1. Pick your outdoor sensor in the Home Controller (when adding it, or with Repair).
2. In the zone, pick the floor's relay as **Relay** with **Relay controls: Heating on/off**. The
   floor's own thermostat keeps the temperature.
3. In the zone settings turn on **Heat only when cold outside**, for example heat below −10 °C
   and stop above −8 °C.

## Boost a room

Press **Boost**, or use **Boost zone** in a flow. The zone heats to comfort plus the **Boost
amount** (default 1 °C) for the **Boost time** (default 60 minutes), whatever the occupancy and
price. Press Boost again to stop. Manual and Off also stop a boost.

## Leave for days

Use **Set away until** with the last day of the trip, or press **Away** on the controller (or a
switch or panel button bound to it). All zones go to eco and nothing cools. Air conditioners set
to eco fan keep heating at the eco setpoint. Away ends after the given day. To end it earlier,
press **Away** again or use **Back home**, for example when the first person comes home.

The Hot Tub and the Water Heater skip their weekly ready times while Away is on; ready times
set with **Ready at a time** or **Heating ready** still count. Their reason says until when. The
Hot Tub's own controller holds the water; a Water Heater holds only **Keep**.

## Control a zone manually

Set the zone mode to **Manual**, and the app stops writing to the zone's devices. In Auto, a
setpoint changed manually on a thermostat is put back after 30 minutes.

## Get an alert when a room gets cold

Set the zone's **Low temperature alarm** (default 10 °C). Below it the zone's problem alarm
turns on. The app does not heat because of it. Use the problem alarm in a flow to send a
notification.

## See why a zone does what it does

Each zone shows a short **Reason** that fits the tile, for example:

- `Home: comfort`, `Out: eco` or `Away: eco`
- `Lower: spike` or `Higher: storing`
- `Boost to 07:25`
- `Window open: eco`
- `No ctrl: last` or `Cold: 12.5 °C` (these come first)

The **Target changed** trigger has the full reason as a token, with the plan's times and what each
device did, for example `Lower: price spike 07:00-09:00` or `Season off; <device>: fan`. A device
that fails turns **Problem** on.

The Home Controller shows the price reason, for example `Normal`, `Lower: price spike 07:00-09:00`
or `Expensive: over 0.15 €/kWh`.
