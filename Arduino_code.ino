/*
Alexi's take on the OneTouch roof control unit.

Code to fully open or close a 986 Boxster's roof when the roof button is pressed three times in quick succession (within 800ms). 
Pressing either button during operation will stop the roof (so you can still get the roof into service mode).
Pressing and holding a button moves the roof for as long as it is held. This can be turned off, and the setting is remembered:
hold a button while turning the ignition on, then release it within 10 seconds. Open turns it on, close turns it off.

This contrasts with the ‘one touch’ approach, which is more convenient, but leaves a risk of accidentally closing the roof at high speed 
if you’ve also taken the steps to bypass the handbrake/no speed requirements.
 */

#include <EEPROM.h>

const int RXLED = 17;                   // LOW is on

const int output_pin_open = 8;
const int output_pin_close = 7;
const int input_pin_open = 6;
const int input_pin_close = 5;

// All times are in milliseconds
const unsigned long tap_window = 800;               // first to third press must fit in this
const unsigned long hold_time = 500;                // a press this long moves the roof until released
const unsigned long roof_operating_period = 15000;  // time taken for the roof to fully open or close
const unsigned long debounce_time = 20;             // shorter signals are ignored

// A button held at power-on and released within this time changes the press and hold setting
const unsigned long setting_hold_max = 10000;
const unsigned long setting_noise_time = 500;       // ignores electrical noise as the ignition comes on

// The setting is stored twice. Either copy saying "off" means off; a blank chip means on.
const int setting_address = 0;
const byte SETTING_ON = 0x5A;
const byte SETTING_OFF = 0xA5;

// Used as the index into the arrays below
const int OPEN = 0;
const int CLOSE = 1;
const int input_pins[2] = {input_pin_open, input_pin_close};
const int output_pins[2] = {output_pin_open, output_pin_close};

enum RoofState
{
  ROOF_IDLE,              // stopped, watching for taps or a hold
  ROOF_ONE_TOUCH,         // running after three taps
  ROOF_HOLD,              // running while the button is held
  ROOF_SETTING,           // stopped, a button has been held since power-on
  ROOF_WAIT_FOR_RELEASE   // stopped, ignoring the buttons until both are released
};

// Start by waiting for release, so a button stuck down at power-on does nothing
RoofState roof_state = ROOF_WAIT_FOR_RELEASE;
int roof_direction = OPEN;
int setting_button = OPEN;
bool hold_enabled = true;
unsigned long run_start_time = 0;

bool switch_on[2] = {false, false};       // the switch right now
bool pressed[2] = {false, false};         // the switch after debouncing
unsigned long steady_time[2] = {0, 0};    // last time the two above agreed

int tap_button = OPEN;
int tap_count = 0;
unsigned long tap_times[3] = {0, 0, 0};   // the last three presses, newest last

void setup()
{
  Serial.begin(9600);

  for (int i = 0; i < 2; i++)
  {
    digitalWrite(output_pins[i], LOW);
    pinMode(output_pins[i], OUTPUT);
    pinMode(input_pins[i], INPUT);        // external pull-down resistors
    pressed[i] = digitalRead(input_pins[i]) == HIGH;
  }

  pinMode(RXLED, OUTPUT);
  digitalWrite(RXLED, HIGH);

  hold_enabled = EEPROM.read(setting_address) != SETTING_OFF && EEPROM.read(setting_address + 1) != SETTING_OFF;

  if (pressed[OPEN] != pressed[CLOSE])
  {
    setting_button = pressed[OPEN] ? OPEN : CLOSE;
    roof_state = ROOF_SETTING;
  }
}

void loop()
{
  unsigned long current_time = millis();
  bool was_pressed[2];

  for (int i = 0; i < 2; i++)
  {
    was_pressed[i] = pressed[i];
    switch_on[i] = digitalRead(input_pins[i]) == HIGH;

    if (switch_on[i] == pressed[i])
    {
      steady_time[i] = current_time;
    }
    else if (current_time - steady_time[i] >= debounce_time)
    {
      pressed[i] = switch_on[i];
      steady_time[i] = current_time;
    }
  }

  int other_button = 1 - roof_direction;

  switch (roof_state)
  {
    case ROOF_IDLE:
      Check_buttons(current_time, was_pressed[OPEN], was_pressed[CLOSE]);
      break;

    case ROOF_ONE_TOUCH:
      // Stopping does not wait for the debounce
      if (switch_on[OPEN] || switch_on[CLOSE] || current_time - run_start_time >= roof_operating_period)
      {
        Stop_roof();
      }
      break;

    case ROOF_HOLD:
      if (!pressed[roof_direction] || switch_on[other_button] || current_time - run_start_time >= roof_operating_period)
      {
        Stop_roof();
      }
      break;

    case ROOF_SETTING:
      // millis() starts at power-on, so it is also how long the button has been held
      if (switch_on[1 - setting_button] || current_time > setting_hold_max)
      {
        roof_state = ROOF_WAIT_FOR_RELEASE;
      }
      else if (!pressed[setting_button])
      {
        if (current_time >= setting_noise_time)
        {
          Save_hold_setting(setting_button == OPEN);
        }
        roof_state = ROOF_WAIT_FOR_RELEASE;
      }
      break;

    case ROOF_WAIT_FOR_RELEASE:
      if (!switch_on[OPEN] && !switch_on[CLOSE] && !pressed[OPEN] && !pressed[CLOSE])
      {
        roof_state = ROOF_IDLE;
      }
      break;
  }
}

//FUNCTIONS//

void Check_buttons(unsigned long current_time, bool open_was_pressed, bool close_was_pressed)
{
  // Both at once is not a valid request
  if (pressed[OPEN] && pressed[CLOSE])
  {
    Stop_roof();
    return;
  }

  if (pressed[OPEN] && !open_was_pressed)
  {
    Count_tap(OPEN, current_time);
  }
  else if (pressed[CLOSE] && !close_was_pressed)
  {
    Count_tap(CLOSE, current_time);
  }

  if (tap_count == 0)
  {
    return;
  }

  if (pressed[tap_button])
  {
    if (current_time - tap_times[2] >= hold_time)
    {
      if (hold_enabled)
      {
        Start_roof(tap_button, ROOF_HOLD, current_time);
      }
      else
      {
        tap_count = 0;    // too long to be a tap
      }
    }
  }
  else if (tap_count == 3 && tap_times[2] - tap_times[0] <= tap_window)
  {
    // The third tap has been released
    Start_roof(tap_button, ROOF_ONE_TOUCH, current_time);
  }
}

void Count_tap(int button, unsigned long current_time)
{
  // Tapping the other button starts the count again
  if (button != tap_button)
  {
    tap_count = 0;
    tap_button = button;
  }

  tap_times[0] = tap_times[1];
  tap_times[1] = tap_times[2];
  tap_times[2] = current_time;

  if (tap_count < 3)
  {
    tap_count++;
  }
  Serial.println(tap_count);
}

void Save_hold_setting(bool enabled)
{
  hold_enabled = enabled;
  // update() only writes if the value has changed, which saves wear
  EEPROM.update(setting_address, enabled ? SETTING_ON : SETTING_OFF);
  EEPROM.update(setting_address + 1, enabled ? SETTING_ON : SETTING_OFF);
  Serial.println(enabled ? "Hold on" : "Hold off");
}

void Start_roof(int direction, int new_state, unsigned long current_time)
{
  digitalWrite(output_pins[1 - direction], LOW);
  digitalWrite(output_pins[direction], HIGH);
  digitalWrite(RXLED, LOW);

  roof_direction = direction;
  roof_state = (RoofState)new_state;
  run_start_time = current_time;
  tap_count = 0;
}

void Stop_roof()
{
  digitalWrite(output_pin_open, LOW);
  digitalWrite(output_pin_close, LOW);
  digitalWrite(RXLED, HIGH);

  roof_state = ROOF_WAIT_FOR_RELEASE;
  tap_count = 0;
}
