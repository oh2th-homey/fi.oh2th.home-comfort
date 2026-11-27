# Heating Zone

To add a zone, give it a name and pick its devices room by room. A device can be both a
controlled device and a sensor. On the second page you set options for each device (see
[Zone devices](Zone-devices)). To change the devices later, use **Repair** in the zone's device
settings.

<img src="images/zone-select-bathroom.png" alt="Picking the devices of a zone" width="300">

The zone shows:

- **Comfort heat** and **Eco heat**. Comfort is used when someone is home, eco when nobody is
  home. With prices the zone plans a little lower or higher around them (see
  [Heat on the best prices](How-to#heat-on-the-best-prices)). Eco is never warmer than comfort; if you move one past the other,
  both move.
- **Comfort cool** and **Eco cool**, only when the zone has an air conditioner. Eco cool is never
  cooler than comfort cool. A zone without one switches its devices off in the cooling season.
- **Zone mode**: Auto, Manual or Off. In Manual the app leaves the devices alone. Off switches
  the zone's devices off.
- **Boost**: comfort plus the boost amount for the boost time. Press it again to stop early.
- **Target now** (the dial, read only): the temperature the zone aims at right now. Change
  comfort heat and eco heat instead. Empty when no device aims at a temperature, for example an
  air conditioner on fan in eco.
- **Plan**: the zone's level now, Lower, Target or Higher. Empty when the plan doesn't set the
  target, for example during boost.
- **Follow home**: hours left, shown only while a temporary Follow home runs (see
  [Guests in the guest room](How-to#guests-in-the-guest-room)).
- The zone temperature and humidity, and a **Reason** that explains what the zone does.
- **Heating power**, only when the zone has power meters: the sum of their readings. In Homey
  Energy and Climate, count either the zone or its own devices, not both (see [Setup](Setup)).
- With power meters also **Energy today**, from midnight.
- [Graphs](Graphs) of today and tomorrow: temperature, target and the lower blocks.

<img src="images/zone-device.png" alt="A zone in eco during a price peak" width="300">

## Settings

- **Heat all year**: keeps heating in the cooling and off seasons, for example a bathroom floor.
- **Occupancy**: Follows home, Always eco (for example a guest room) or Always comfort.
- **Auxiliary heater**: for a heater that backs up another one, such as ceiling heaters next to a
  heat pump. The zone stays at eco and goes to comfort only while the room is half a degree (°C)
  or more below comfort, then back to eco when it reaches comfort. It doesn't follow the price
  plan; while it heats at comfort, **Expensive now** sets it to eco. Out, Away, boost and open windows work as usual. Works best with
  a room temperature sensor in the zone rather than only the heater's own.
- **Low temperature alarm** (default 10 °C, 0 = off).
- **Boost amount** and **Boost time**.
- **Eco after door/window open**: how long a door or window may be open before the zone goes to
  eco (default 2 minutes).
- **Learned** (read only): the offset, the price window and the dead band the zone has learned,
  and a step on trial (see [Heat on the best prices](How-to#heat-on-the-best-prices)).
- **Heat only when cold outside**, with **Heat below** and **Stop above**.
- **Relay minimum on and off time**.

## Temperature units

Homey shows the dials and temperatures in °C or °F, depending on the location of your Homey.
The reason texts follow the same unit. Zone settings, the configure page and the values in this
app's flow cards are always in °C.
