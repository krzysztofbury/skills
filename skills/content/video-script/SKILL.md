---
name: video-script
description: Write a one-page script for a video recorded in one take, from a blog post, notes or a demo. Use when writing or tightening a video, YouTube or screencast script, planning a live demo walkthrough, or preparing to record. Hands off to video-edit after recording.
---

# Video script

Write a **beat sheet** for **one take**: a single page the presenter glances
at while recording, not a production document. Every fact comes from the
source or from a real run. After recording, `video-edit` takes over.

## Configuration

Resolve in this order: the user's instruction, then
`~/.config/video-script/config.json`.

| Key | Meaning | Default |
| --- | --- | --- |
| `language` | Script language | the source's language |
| `channel` | Channel or brand name for the intro | none: no name in the intro |
| `sign_off` | Closing line, used verbatim | none: end on the outro question |
| `minutes` | Target length | 8 |

```json
{ "language": "en", "channel": "Example Channel", "sign_off": "See you in the next one.", "minutes": 8 }
```

## Steps

1. **Read the source.** The post, notes, repository or demo kit the video is
   about. List the facts the video will use (numbers, outputs, error
   messages, commands) with where each comes from. A fact with no source
   becomes an open question for the user. Done when every number and output
   in the script can point to its source.
2. **Plan the take.** List every step with a wait in it (an agent run, a
   workload, a build, a deploy) and its real duration. Start each one early
   and fill its wait with explanation beats in a second pane or window, so
   the demo finishes while you talk. A wait no talk can fill becomes one
   marked cut for the edit. A live demo runs only what the source supplies
   (its data, setup and commands); where the source has code but nothing to
   run it on, the beat shows that code and its printed output on screen. A
   demo needing data or setup the source lacks is an open question for the
   user. Done when no beat waits idle on a running step and every on-screen
   output is one the source prints.
3. **Ground the beats.** State in one line what the viewer already knows.
   Each beat leans only on that line or on an idea an earlier beat
   introduced; a beat that needs an idea nothing has introduced gets a
   grounding beat before it, or the idea moves to the prerequisite line.
4. **Write the beat sheet** in the shape below. Done when it fits one page:
   at most 3 setup lines, at most 10 beats, 2 to 4 talking points per beat,
   each point under 15 words, and only the hook and the outro written word
   for word.
5. **Check the commands.** Run every command the take uses when the
   environment allows, in order, from a clean state. Done when the
   beat sheet's `Not run yet` line names every command you did not run,
   or says `none`.
6. **Hand over** the beat sheet. Offer titles, a description or Shorts as a
   separate follow-up only; Shorts are cut from the recording with
   `video-edit`.

## Beat sheet

```markdown
# <Video title>

One take, about <N> minutes. <One sentence on how the take flows, e.g. which
step starts early and what fills its wait.>

Viewer knows: <prerequisites, one line>.

Not run yet: <commands not run before writing, or "none">.

## Before you hit record

- <setup that must exist before recording: services up, panes, exports>
- <the reset command for a retake>

## The take

**1. Hook (0:00, face cam)**
"<word for word, 2 or 3 sentences: the surprising fact or the problem>"

**2. <Beat name> (<start time>, <face cam, left pane or right pane>: `<command>`)**
- <talking point>
- <talking point; point at the number on screen>

...

**<N>. Outro (<start time>, face cam)**
"<word for word: the question for the comments, where the links are, sign-off>"

## Links for the description

- <every link the outro mentions>
```

Talking points are cues, not sentences to read: a noun phrase or a short
clause the presenter expands in their own words. Times are targets for the
pace, rounded to 30 seconds.
